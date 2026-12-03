// Team certificates: issued on approval, replaced on a designation change, ended with the appointment
// Runs against an in-memory stand-in for the tables involved (no database).
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { resetDb } from "./support/fakeDatabase.mjs";

const { syncTeamCertificates } = await import("../../src/services/certificates.service.js");

// An in-memory stand-in for the tables certificates touch, answering only the queries the team-certificate code makes.
const state = { appointments: [], certs: [], types: [], notes: [], seq: 0 };
const live = (c) => c.status === "issued" || c.status === "pending";

function answer(q, params) {
  if (q.includes("FROM team_appointments a JOIN designations d")) return state.appointments.filter((a) => a.user_id === params[0]);
  if (q.startsWith("SELECT * FROM certificates WHERE user_id = $1 AND appointment_id IS NOT NULL")) return state.certs.filter((c) => c.user_id === params[0] && c.appointment_id && live(c)).map((c) => ({ ...c }));
  if (q.startsWith("SELECT * FROM certificate_types WHERE rule = 'team'")) return state.types;
  if (q.startsWith("INSERT INTO notifications")) return state.notes.push({ user: params[0], title: params[3], link: params[5] }), [{ id: "n" }];
  if (q.startsWith("INSERT INTO certificates (number, user_id, kind, type_id")) {
    const [number, user_id, kind, type_id, template_id, event_id, registration_id, appointment_id, title, detail, lang, status] = params;
    // the database's rule: one live certificate per appointment
    if (appointment_id && state.certs.some((c) => c.appointment_id === appointment_id && live(c))) return [];
    const row = { id: `c${++state.seq}`, number, user_id, kind, type_id, template_id, event_id, registration_id, appointment_id, title, detail: JSON.parse(detail), lang, status, replaced_by: null };
    state.certs.push(row);
    return [row];
  }
  if (q.startsWith("UPDATE certificates SET status = 'ended'")) {
    state.certs.filter((c) => c.id === params[0] && live(c)).forEach((c) => Object.assign(c, { status: "ended", revoke_reason: "The appointment ended." }));
    return [];
  }
  if (q.startsWith("UPDATE certificates SET title = $2, detail = $3::jsonb WHERE id = $1 AND status = 'pending'")) {
    state.certs.filter((c) => c.id === params[0] && c.status === "pending").forEach((c) => Object.assign(c, { title: params[1], detail: JSON.parse(params[2]) }));
    return [];
  }
  if (q.startsWith("WITH old AS ( UPDATE certificates SET status = $9")) {
    const [id, newId, , reason, number, templateId, title, lang, status, detail] = params;
    const old = state.certs.find((c) => c.id === id && c.status === "issued");
    if (!old) return [];
    Object.assign(old, { status, replaced_by: newId, revoke_reason: reason });
    const row = { ...old, id: newId, number, status: "issued", replaced_by: null, revoke_reason: null, template_id: templateId ?? old.template_id, title: title ?? old.title, lang: lang ?? old.lang, detail: detail ? JSON.parse(detail) : old.detail };
    state.certs.push(row);
    return [row];
  }
  if (q.startsWith("INSERT INTO audit_logs")) return [];
  throw new Error("unexpected query: " + q.slice(0, 100));
}

beforeEach(() => resetDb(answer));

describe("Team certificates", () => {
  const type = (key, extra = {}) => ({ id: `t-${key}`, key, names: { en: key }, rule: "team", is_active: true, requires_approval: false, ...extra });
  const appt = (id, extra = {}) => ({ id, user_id: "u1", status: "approved", designation_id: "d-sec", body_id: "b-jp", since: "2026-11-21T10:00:00Z", designation: "Secretary", certificate_eligible: true, place: "Jaipur", team: "national", ...extra });
  const reset = (types = [type("national_team"), type("management_team")]) => Object.assign(state, { appointments: [], certs: [], types, notes: [], seq: 0 });
  const liveOf = (a) => state.certs.filter((c) => c.appointment_id === a && ["issued", "pending"].includes(c.status));

  it("an approved appointment gets one certificate, once", async () => {
    reset();
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    await syncTeamCertificates("u1");
    assert.equal(state.certs.length, 1);
    const [c] = state.certs;
    assert.equal(c.kind, "national_team");
    assert.equal(c.status, "issued");
    assert.equal(c.title, "Secretary, Jaipur");
    assert.equal(c.detail.designation, "Secretary");
    assert.equal(c.detail.team, "national");
    assert.match(c.number, /^SJ-\d{4}-[A-Z2-9]{7}$/);
    assert.equal(state.notes.length, 1);
    assert.equal(state.notes[0].link, `/certificates/${c.number}`);
  });

  it("an appointment still waiting (payment or approval) gets none", async () => {
    reset();
    state.appointments = [appt("a1", { status: "pending_payment" }), appt("a2", { status: "pending_approval" })];
    await syncTeamCertificates("u1");
    assert.equal(state.certs.length, 0);
  });

  it("a designation that gives no certificate gets none", async () => {
    reset();
    state.appointments = [appt("a1", { certificate_eligible: false })];
    await syncTeamCertificates("u1");
    assert.equal(state.certs.length, 0);
  });

  it("a type switched off issues nothing", async () => {
    reset([type("national_team", { is_active: false })]);
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    assert.equal(state.certs.length, 0);
  });

  it("a type that needs approval makes it pending, and tells nobody yet", async () => {
    reset([type("national_team", { requires_approval: true })]);
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    assert.equal(state.certs[0].status, "pending");
    assert.equal(state.notes.length, 0);
  });

  it("an upgrade replaces the certificate with a new number for the new designation", async () => {
    reset();
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    const first = state.certs[0];
    state.appointments = [appt("a1", { designation_id: "d-pres", designation: "President" })];
    await syncTeamCertificates("u1");
    assert.equal(state.certs.length, 2);
    assert.equal(first.status, "replaced");
    const [now] = liveOf("a1");
    assert.equal(now.title, "President, Jaipur");
    assert.notEqual(now.number, first.number);
    assert.equal(first.replaced_by, now.id);
    assert.equal(first.revoke_reason, "The designation changed.");
    assert.equal(state.notes.length, 2);
  });

  it("a move to another body also replaces it", async () => {
    reset();
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    state.appointments = [appt("a1", { body_id: "b-kh", place: "Khatu" })];
    await syncTeamCertificates("u1");
    assert.equal(liveOf("a1")[0].title, "Secretary, Khatu");
  });

  it("a change while still pending updates the pending one instead", async () => {
    reset([type("national_team", { requires_approval: true })]);
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    state.appointments = [appt("a1", { designation_id: "d-pres", designation: "President" })];
    await syncTeamCertificates("u1");
    assert.equal(state.certs.length, 1);
    assert.equal(state.certs[0].status, "pending");
    assert.equal(state.certs[0].title, "President, Jaipur");
  });

  it("an appointment that ends marks its certificate ended", async () => {
    reset();
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    state.appointments = [appt("a1", { status: "ended" })];
    await syncTeamCertificates("u1");
    assert.equal(state.certs[0].status, "ended");
  });

  it("a deleted appointment ends its certificate too", async () => {
    reset();
    state.appointments = [appt("a1")];
    await syncTeamCertificates("u1");
    state.appointments = [];
    await syncTeamCertificates("u1");
    assert.equal(state.certs[0].status, "ended");
  });

  it("each team gives its own kind, and two appointments give two certificates", async () => {
    reset();
    state.appointments = [appt("a1"), appt("a2", { team: "management", designation: "Department Head", place: "Finance & Accounts", body_id: "b-fin" })];
    await syncTeamCertificates("u1");
    assert.deepEqual(state.certs.map((c) => c.kind).sort(), ["management_team", "national_team"]);
  });

  it("a database error never stops the team action", async () => {
    reset();
    state.appointments = null; // makes the stand-in throw
    await syncTeamCertificates("u1");
  });
});
