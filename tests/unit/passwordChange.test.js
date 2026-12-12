// After a password change: this device stays signed in with new tokens, every other sign-in ends at once.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { resetDb } from "./support/fakeDatabase.mjs";

resetDb(() => []);
const { default: app } = await import("../../src/app.js");
const { forgetAccount } = await import("../../src/middleware/accountStatus.js");
const { AuthService } = await import("../../src/services/auth.service.js");
const { signAccessToken } = await import("../../src/utils/tokens.js");
const { env } = await import("../../src/config/env.js");

const ME = "00000000-0000-4000-8000-0000000000aa";
const sha = (t) => createHash("sha256").update(t).digest("hex");
const minutesAgo = (n) => Math.floor(Date.now() / 1000) - n * 60;
const access = (iat) => jwt.sign({ sub: ME, role: "devotee", iat }, process.env.JWT_ACCESS_SECRET, { expiresIn: "12h" });

let server;
let base;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());

let user;
let tokens;
beforeEach(async () => {
  forgetAccount(ME);
  user = { id: ME, full_name: "Asha", email: "asha@example.invalid", mobile: "9876543210", role: "devotee", is_blocked: false, password_hash: await bcrypt.hash("Old@12345", 4), validAfter: null };
  tokens = new Map();
  resetDb((q, p) => {
    if (q.startsWith("SELECT role,")) return [{ role: user.role, valid_after: user.validAfter }];
    if (q.startsWith("UPDATE users SET password_hash")) return ([user.password_hash, user.validAfter] = [p[0], new Date(p[1] * 1000).toISOString()]), [];
    if (q.startsWith("SELECT password_hash FROM users")) return [user];
    if (q.startsWith("SELECT email, full_name FROM users")) return [user];
    if (q.startsWith("SELECT id, user_id FROM password_resets")) return [{ id: "r1", user_id: ME }];
    if (/^SELECT id, full_name.* FROM users/.test(q)) return [user];
    if (q.startsWith("INSERT INTO refresh_tokens")) return tokens.set(p[0], { id: p[0], user_id: p[1], token_hash: p[2], remember: p[3], expires_at: new Date(p[4] * 1000), revoked_at: null, replaced_by: null }), [];
    if (q.startsWith("SELECT t.*")) return tokens.has(p[0]) ? [{ ...tokens.get(p[0]), valid_after: user.validAfter }] : [];
    if (q.startsWith("UPDATE refresh_tokens SET revoked_at = NOW(), replaced_by")) return Object.assign(tokens.get(p[0]), { revoked_at: new Date(), replaced_by: p[1] }), [];
    if (q.includes("WHERE user_id = $1") && q.startsWith("UPDATE refresh_tokens")) return [...tokens.values()].forEach((t) => (t.revoked_at ??= new Date())), [];
    if (q.includes("registration_payments")) return [{ paid: 0 }];
    return [];
  });
});

/** A refresh token saved some minutes ago. */
function saved(iat, over = {}) {
  const id = crypto.randomUUID();
  const token = jwt.sign({ sub: ME, rem: true, jti: id, iat }, env.jwt.refreshSecret, { expiresIn: "7d" });
  tokens.set(id, { id, user_id: ME, token_hash: sha(token), remember: true, expires_at: new Date(Date.now() + 1e8), revoked_at: null, replaced_by: null, ...over });
  return token;
}
const call = (path, token, body) => fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
const works = async (token) => (await call("/auth/me", token)).status === 200;
const refresh = (token) => fetch(`${base}/auth/refresh`, { method: "POST", headers: { Cookie: `ssj_refresh=${token}` } });
const change = (token) => call("/me/password", token, { currentPassword: "Old@12345", newPassword: "New@12345", confirmPassword: "New@12345" });

describe("changing the password", () => {
  it("keeps this device signed in: a new access token and a new refresh token, and both work", async () => {
    const res = await change(access(minutesAgo(5)));
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.ok(await works(data.accessToken), "the new access token works");
    const cookie = res.headers.get("set-cookie").match(/ssj_refresh=([^;]+)/)[1];
    const again = await refresh(cookie);
    assert.equal(again.status, 200, "the new refresh token works");
    assert.ok(await works((await again.json()).data.accessToken), "and so does the access token it gives");
  });

  it("stops the old access token at once, on this device and every other", async () => {
    const [here, elsewhere] = [access(minutesAgo(5)), access(minutesAgo(60))];
    assert.ok((await works(here)) && (await works(elsewhere)), "both work before");
    await change(here);
    assert.deepEqual([await works(here), await works(elsewhere)], [false, false]);
  });

  it("stops every old refresh token, even one swapped a moment ago", async () => {
    const other = saved(minutesAgo(60));
    const justSwapped = saved(minutesAgo(60), { revoked_at: new Date(), replaced_by: crypto.randomUUID() });
    await change(access(minutesAgo(5)));
    assert.deepEqual([(await refresh(other)).status, (await refresh(justSwapped)).status], [401, 401]);
  });

  it("changes nothing when the current password is wrong", async () => {
    const mine = access(minutesAgo(5));
    assert.equal((await call("/me/password", mine, { currentPassword: "nope", newPassword: "New@12345", confirmPassword: "New@12345" })).status, 400);
    assert.ok(await works(mine));
  });

  it("a reset from the forgot-password code ends every sign-in too", async () => {
    const [mine, saves] = [access(minutesAgo(5)), saved(minutesAgo(5))];
    assert.ok(await works(mine));
    await AuthService.resetPassword({ token: "x", password: "New@12345" });
    assert.deepEqual([await works(mine), (await refresh(saves)).status], [false, 401]);
  });
});

describe("ordinary use", () => {
  it("a refresh token gives a working access token, and is swapped for a new one", async () => {
    const mine = saved(minutesAgo(60));
    const res = await refresh(mine);
    assert.equal(res.status, 200);
    assert.ok(await works((await res.json()).data.accessToken));
    assert.notEqual(res.headers.get("set-cookie").match(/ssj_refresh=([^;]+)/)[1], mine);
  });
  it("an access token lasts 12 hours", () => {
    const { iat, exp } = jwt.decode(signAccessToken({ id: ME, role: "devotee" }));
    assert.equal(exp - iat, 12 * 60 * 60);
  });
});
