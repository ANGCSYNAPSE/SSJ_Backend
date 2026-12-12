// Deleting or blocking an account signs it out at once, and the users list can delete several accounts together.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { db, resetDb } from "./support/fakeDatabase.mjs";

// user.model.js builds a column list with sql`` when it loads; answer it before the app is imported.
resetDb(() => []);
const { default: app } = await import("../../src/app.js").then((m) => ({ default: m.default ?? m.app }));
const { forgetAccount } = await import("../../src/middleware/accountStatus.js");

const ADMIN = "00000000-0000-4000-8000-000000000001";
const A = "00000000-0000-4000-8000-0000000000aa";
const B = "00000000-0000-4000-8000-0000000000bb";
const BOSS = "00000000-0000-4000-8000-000000000002";
const token = (sub, role, iat) => jwt.sign({ sub, role, ...(iat ? { iat } : {}) }, process.env.JWT_ACCESS_SECRET, { expiresIn: "1d" });

let server;
let base;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());

/** A tiny users table: who exists, who is deleted or blocked, and which sessions were ended. */
let people;
let revoked;
/** The admin has a role limited to "manage users". */
let limited;
beforeEach(() => {
  for (const id of [ADMIN, A, B, BOSS]) forgetAccount(id);
  limited = false;
  people = {
    [ADMIN]: { role: "admin", deleted: false, blocked: false },
    [A]: { role: "devotee", deleted: false, blocked: false },
    [B]: { role: "devotee", deleted: false, blocked: false },
    [BOSS]: { role: "admin", deleted: false, blocked: false },
  };
  revoked = [];
  resetDb((q, params) => {
    if (q.startsWith("SELECT role,")) {
      const p = people[params[0]];
      return p && !p.deleted && !p.blocked ? [{ role: p.role, valid_after: p.validAfter ?? null }] : [];
    }
    if (q.startsWith("UPDATE users SET tokens_valid_after = NOW()")) {
      people[params[0]].validAfter = new Date(Date.now() + 1000).toISOString();
      return [];
    }
    if (q.startsWith("SELECT u.admin_role_id")) return [limited ? { admin_role_id: "r1", key: "people", name: "People", permissions: ["users.manage"] } : { admin_role_id: null }];
    // which of these accounts are admins
    if (q.startsWith("SELECT id FROM users WHERE id = ANY") && q.includes("AND role =")) return params[0].filter((id) => people[id]?.role === params[1]).map((id) => ({ id }));
    if (/^SELECT id, full_name[\s\S]*WHERE id = /.test(q) && people[params[0]]) return [{ id: params[0], full_name: "Someone", email: "someone@example.invalid", mobile: "9000000000", role: people[params[0]].role }];
    if (q.startsWith("UPDATE users SET") && q.includes("role =")) {
      const id = params.at(-1);
      people[id].role = params[q.match(/\brole = \$(\d+)/)[1] - 1];
      return [{ id, role: people[id].role }];
    }
    // bulk delete: which of the chosen accounts exist (never the admin's own)
    if (q.startsWith("SELECT id FROM users WHERE id = ANY")) {
      const [ids, keep] = params;
      return ids.filter((id) => id !== keep && people[id] && !people[id].deleted).map((id) => ({ id }));
    }
    // archive_user moves the person to deleted_users and removes them from users
    if (q.startsWith("SELECT archive_user(")) {
      const p = people[params[0]];
      if (!p || p.deleted) return [{ done: false }];
      p.deleted = true;
      p.deletedBy = params[1];
      return [{ done: true }];
    }
    if (q.startsWith("UPDATE refresh_tokens SET revoked_at")) return revoked.push(params[0]), [];
    if (q.startsWith("SELECT id, full_name")) return [];
    if (q.includes("notifications")) return [{ count: 0 }];
    throw new Error(`unexpected query: ${q.slice(0, 90)}`);
  });
});

const call = (path, { method = "GET", who, body } = {}) =>
  fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${who}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

describe("deleting accounts", () => {
  it("a deleted person's sign-in stops working on the very next request", async () => {
    const devoteePass = token(A, "devotee");
    assert.equal((await call("/notifications/count", { who: devoteePass })).status, 200, "works before");

    const res = await call(`/admin/users/${A}`, { method: "DELETE", who: token(ADMIN, "admin") });
    assert.equal(res.status, 204);
    assert.deepEqual(revoked, [A], "every saved sign-in of that person is ended");
    assert.equal(people[A].deletedBy, ADMIN, "the deleted-users table records which admin deleted them");

    const after = await call("/notifications/count", { who: devoteePass });
    assert.equal(after.status, 401);
    assert.match((await after.json()).message, /no longer active/);
  });

  it("bulk delete removes the chosen accounts, signs them out, and never deletes the admin doing it", async () => {
    const res = await call("/admin/users/bulk-delete", { method: "POST", who: token(ADMIN, "admin"), body: { ids: [A, B, ADMIN, A] } });
    assert.equal(res.status, 200);
    const { data, message } = await res.json();
    assert.deepEqual(data.deleted.sort(), [A, B].sort());
    assert.equal(data.skippedSelf, true);
    assert.match(message, /2 accounts deleted\. Your own account was kept\./);
    assert.deepEqual(revoked.sort(), [A, B].sort());
    assert.equal(people[ADMIN].deleted, false);
    assert.equal((await call("/notifications/count", { who: token(B, "devotee") })).status, 401);
  });

  it("bulk delete refuses an empty or malformed list", async () => {
    const admin = token(ADMIN, "admin");
    assert.equal((await call("/admin/users/bulk-delete", { method: "POST", who: admin, body: { ids: [] } })).status, 400);
    assert.equal((await call("/admin/users/bulk-delete", { method: "POST", who: admin, body: { ids: ["not-an-id"] } })).status, 400);
  });

  it("a devotee cannot bulk delete", async () => {
    const res = await call("/admin/users/bulk-delete", { method: "POST", who: token(A, "devotee"), body: { ids: [B] } });
    assert.equal(res.status, 403);
    assert.equal(people[B].deleted, false);
  });

  it("a blocked person is refused, and a token claiming admin gets only the role the database says", async () => {
    people[A].blocked = true;
    assert.equal((await call("/notifications/count", { who: token(A, "devotee") })).status, 401);
    forgetAccount(B);
    const forged = await call("/admin/users/bulk-delete", { method: "POST", who: token(B, "admin"), body: { ids: [A] } });
    assert.equal(forged.status, 403, "the role comes from the database, not the token");
  });

  it("sign out everywhere: sign-ins made before it stop working, a new sign-in works", async () => {
    const before = token(A, "devotee", Math.floor(Date.now() / 1000) - 60);
    const res = await call("/auth/logout-everywhere", { method: "POST", who: before });
    assert.equal(res.status, 200);
    assert.deepEqual(revoked, [A], "saved sign-ins are ended");
    forgetAccount(A);
    const old = await call("/notifications/count", { who: before });
    assert.equal(old.status, 401);
    assert.match((await old.json()).message, /signed out/);
    const fresh = token(A, "devotee", Math.floor(Date.now() / 1000) + 5);
    assert.equal((await call("/notifications/count", { who: fresh })).status, 200);
  });
});

describe("an admin limited to managing users", () => {
  const as = token(ADMIN, "admin");
  const patch = (id, body) => call(`/admin/users/${id}`, { method: "PATCH", who: as, body });

  it("cannot make anyone an admin, by any route", async () => {
    limited = true;
    for (const res of [
      await patch(A, { role: "admin" }),
      await call(`/admin/users/${A}/role`, { method: "PATCH", who: as, body: { role: "admin" } }),
      await call(`/admin/users/${A}/ROLE`, { method: "PATCH", who: as, body: { role: "admin" } }),
    ]) assert.equal(res.status, 403);
    assert.equal(people[A].role, "devotee");
  });

  it("cannot edit, block, delete or reset another admin's account", async () => {
    limited = true;
    const results = [
      await patch(BOSS, { email: "taken.over@example.invalid" }),
      await call(`/admin/users/${BOSS}`, { method: "DELETE", who: as }),
      await call("/admin/users/bulk-delete", { method: "POST", who: as, body: { ids: [A, BOSS] } }),
      await call(`/admin/users/${BOSS}/block`, { method: "PATCH", who: as }),
      await call(`/admin/users/${BOSS}/reset-password-link`, { method: "POST", who: as }),
    ];
    assert.deepEqual(results.map((r) => r.status), [403, 403, 403, 403, 403]);
    assert.equal(people[BOSS].deleted, false);
    assert.equal(people[A].deleted, false, "nobody in the list is deleted when one of them is refused");
  });

  it("can still delete a devotee", async () => {
    limited = true;
    assert.equal((await call(`/admin/users/${A}`, { method: "DELETE", who: as })).status, 204);
  });

  it("a full admin can make someone an admin, but not change their own role", async () => {
    assert.equal((await patch(A, { role: "admin" })).status, 200);
    assert.equal(people[A].role, "admin");
    assert.equal((await call(`/admin/users/${ADMIN}/role`, { method: "PATCH", who: as, body: { role: "devotee" } })).status, 400);
  });
});
