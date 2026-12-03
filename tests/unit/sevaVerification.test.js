// Seva verification: points once, certificates as the activity or the team says, undo reverses both
// Runs against an in-memory stand-in for the tables involved (no database).
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { resetDb } from "./support/fakeDatabase.mjs";

const { verify, reject, undo } = await import("../../src/services/sevaActivities.service.js");

// An in-memory stand-in for the tables seva verification touches.
const state = { parts: [], activities: [], ledger: [], certs: [], types: [], notes: [], seq: 0 };

function answer(q, params) {
  if (q.startsWith("SELECT p.*, p.seva_date::text AS seva_day, a.points AS activity_points")) {
    return state.parts
      .filter((p) => params[0].includes(p.id) && ["joined", "reported", "not_verified"].includes(p.status))
      .map((p) => {
        const a = state.activities.find((x) => x.id === p.activity_id);
        return { ...p, seva_day: p.seva_date, activity_points: a?.points ?? null, gives_certificate: a?.gives_certificate ?? null };
      });
  }
  if (q.startsWith("UPDATE seva_participations SET status = 'verified'")) {
    const p = state.parts.find((x) => x.id === params[0] && ["joined", "reported", "not_verified"].includes(x.status));
    if (!p) return [];
    Object.assign(p, { status: "verified", points: params[1] });
    return [{ ...p }];
  }
  if (q.startsWith("INSERT INTO referral_ledger")) {
    const [user_id, points, reason, credit_key] = params;
    const row = state.ledger.find((l) => l.credit_key === credit_key);
    if (row) Object.assign(row, { status: "credited", points, reason });
    else state.ledger.push({ user_id, kind: "seva", points, reason, credit_key, status: "credited" });
    return [];
  }
  if (q.startsWith("SELECT * FROM certificate_types WHERE key = $1")) return state.types.filter((t) => t.key === params[0]);
  if (q.startsWith("INSERT INTO certificates (number, user_id, kind, type_id")) {
    const row = { id: `c${++state.seq}`, number: params[0], user_id: params[1], kind: params[2], title: params[8], detail: JSON.parse(params[9]), status: params[11] };
    state.certs.push(row);
    return [row];
  }
  if (q.startsWith("UPDATE seva_participations SET certificate_id")) {
    state.parts.find((p) => p.id === params[0]).certificate_id = params[1];
    return [];
  }
  if (q.startsWith("UPDATE seva_participations SET status = 'not_verified'") && q.includes("status = 'verified' RETURNING")) {
    const p = state.parts.find((x) => x.id === params[0] && x.status === "verified");
    if (!p) return [];
    p.status = "not_verified";
    return [{ ...p }];
  }
  if (q.startsWith("UPDATE seva_participations SET status = 'not_verified'")) {
    const p = state.parts.find((x) => x.id === params[0] && ["joined", "reported"].includes(x.status));
    if (!p) return [];
    Object.assign(p, { status: "not_verified", admin_note: params[1] });
    return [{ ...p }];
  }
  if (q.startsWith("UPDATE referral_ledger SET status = 'reversed'")) {
    state.ledger.filter((l) => l.credit_key === params[0] && l.status === "credited").forEach((l) => (l.status = "reversed"));
    return [];
  }
  if (q.startsWith("UPDATE certificates SET status = 'revoked'")) {
    const c = state.certs.find((x) => x.id === params[0] && x.status === "issued");
    if (!c) return [];
    c.status = "revoked";
    return [{ ...c }];
  }
  if (q.startsWith("INSERT INTO notifications")) return state.notes.push({ user: params[0], title: params[3] }), [{ id: "n" }];
  if (q.startsWith("INSERT INTO audit_logs")) return [];
  throw new Error("unexpected query: " + q.slice(0, 110));
}

beforeEach(() => resetDb(answer));

describe("Seva verification", () => {
  const reset = () =>
    Object.assign(state, {
      activities: [
        { id: "a1", points: 25, gives_certificate: true },
        { id: "a2", points: 10, gives_certificate: false },
      ],
      parts: [
        { id: "p1", user_id: "u1", activity_id: "a1", title: "Langar at Khatu", seva_date: "2026-11-20", location: "Khatu", status: "joined", points: 0 },
        { id: "p2", user_id: "u2", activity_id: "a2", title: "Water stall", seva_date: "2026-11-21", location: "Jaipur", status: "joined", points: 0 },
        { id: "p3", user_id: "u3", activity_id: null, title: "Fed cows at the gaushala", seva_date: "2026-11-15", location: "Sikar", status: "reported", points: 0 },
      ],
      ledger: [],
      certs: [],
      types: [{ id: "t-seva", key: "seva_participation", names: { en: "Seva Participation Certificate" }, rule: "seva", is_active: true, requires_approval: false }],
      notes: [],
      seq: 0,
    });

  it("verifying an activity's seva credits its points and issues its certificate", async () => {
    reset();
    const r = await verify(["p1"], {}, "admin");
    assert.equal(r.verified, 1);
    assert.deepEqual(state.ledger.map((l) => [l.user_id, l.points, l.credit_key, l.status]), [["u1", 25, "seva:p1", "credited"]]);
    assert.equal(state.certs.length, 1);
    assert.equal(state.certs[0].kind, "seva_participation");
    assert.equal(state.certs[0].title, "Langar at Khatu");
    assert.equal(state.certs[0].detail.date, "2026-11-20");
    assert.equal(state.parts[0].certificate_id, state.certs[0].id);
  });

  it("verifying twice changes nothing the second time", async () => {
    reset();
    await verify(["p1"], {}, "admin");
    const r = await verify(["p1"], {}, "admin");
    assert.equal(r.verified, 0);
    assert.equal(state.ledger.length, 1);
    assert.equal(state.certs.length, 1);
  });

  it("an activity without certificates gives points only", async () => {
    reset();
    await verify(["p2"], {}, "admin");
    assert.equal(state.ledger[0].points, 10);
    assert.equal(state.certs.length, 0);
  });

  it("seva reported on one's own earns nothing unless the team gives it", async () => {
    reset();
    await verify(["p3"], {}, "admin");
    assert.equal(state.ledger.length, 0);
    assert.equal(state.certs.length, 0);
    assert.equal(state.parts[2].status, "verified");
  });

  it("the team can give points and a certificate to a reported seva", async () => {
    reset();
    await verify(["p3"], { points: 15, certificate: true }, "admin");
    assert.equal(state.ledger[0].points, 15);
    assert.equal(state.certs.length, 1);
  });

  it("the team can withhold an activity's certificate", async () => {
    reset();
    await verify(["p1"], { certificate: false }, "admin");
    assert.equal(state.certs.length, 0);
    assert.equal(state.ledger[0].points, 25);
  });

  it("several at once", async () => {
    reset();
    const r = await verify(["p1", "p2", "p3"], {}, "admin");
    assert.equal(r.verified, 3);
    assert.equal(state.ledger.length, 2);
  });

  it("not verified: the person is told why, and nothing is credited", async () => {
    reset();
    await reject("p3", "No one at the gaushala remembers this.", "admin");
    assert.equal(state.parts[2].status, "not_verified");
    assert.equal(state.ledger.length, 0);
    assert.equal(state.notes.length, 1);
  });

  it("undo reverses the points and revokes the certificate", async () => {
    reset();
    await verify(["p1"], {}, "admin");
    await undo("p1", "Verified by mistake", "admin");
    assert.equal(state.parts[0].status, "not_verified");
    assert.equal(state.ledger[0].status, "reversed");
    assert.equal(state.certs[0].status, "revoked");
  });

  it("verified again after an undo: the same ledger row counts again, a new certificate is issued", async () => {
    reset();
    await verify(["p1"], {}, "admin");
    await undo("p1", "Verified by mistake", "admin");
    await verify(["p1"], {}, "admin");
    assert.equal(state.ledger.length, 1);
    assert.equal(state.ledger[0].status, "credited");
    assert.deepEqual(state.certs.map((c) => c.status), ["revoked", "issued"]);
  });

  it("a certificate type switched off: points still count, no certificate", async () => {
    reset();
    state.types[0].is_active = false;
    await verify(["p1"], {}, "admin");
    assert.equal(state.ledger.length, 1);
    assert.equal(state.certs.length, 0);
  });
});
