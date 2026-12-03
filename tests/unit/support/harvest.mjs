// Calls the main service functions against the stand-in database, only to record the SQL they build (SQL_DUMP=<file>).
// The queries are then checked against a real database with scripts/check-sql.mjs (prepared, never run).
// Run: SQL_DUMP=/tmp/q.jsonl node --import ./tests/unit/support/register.mjs tests/unit/support/harvest.mjs
import { resetDb } from "./fakeDatabase.mjs";

const ID = "00000000-0000-4000-8000-000000000001";
const now = new Date().toISOString();
const event = { id: ID, slug: "e", title: "E", status: "published", start_date: now, end_date: null, certificate_rule: "participated", audience: ["all"], audience_users: [], audience_team: { teams: ["national"], designationIds: [ID], bodyId: ID }, allow_attendees: true, volunteers_needed: 1, artists_needed: 1, approval_mode: "manual", registration_limit: 10 };
const type = (rule) => ({ id: ID, key: "membership", rule, rule_value: 5, names: { en: "X" }, texts: { en: { title: "X" } }, is_active: true, is_system: true, requires_approval: false, category: "membership", template_id: ID });

resetDb((q) => {
  if (q.includes("FROM certificate_types")) return [type(globalThis.__rule ?? "membership")];
  if (q.includes("FROM events") || q.startsWith("UPDATE events")) return [event];
  if (q.includes("FROM certificate_templates")) return [{ id: ID, name: "T", design: "shyam", is_default: true, is_active: true, signatories: [] }];
  if (q.includes("FROM seva_activities")) return [{ id: ID, title: "S", status: "open", starts_at: now, ends_at: null, capacity: 5, taken: 0, points: 10 }];
  if (q.includes("FROM users")) return [{ id: ID, full_name: "A", created_at: now, member_no: 1, total: 0, n: 0 }];
  return [{ id: ID, n: 0, total: 0 }];
});

const run = async (label, fn) => {
  try {
    await fn();
  } catch {
    /* only the queries matter */
  }
};

const ev = await import("../../../src/services/events.service.js");
await run("announce", () => ev.announce(ID));
await run("announceDue", () => ev.announceDue());
await run("decide", () => ev.decide(ID, [ID], { status: "approved", attendance: "present", adminNote: "x" }, ID));
await run("registrationsOf", () => ev.registrationsOf(ID));
await run("issueCertificates", () => ev.issueCertificates(ID, ID, [ID]));
await run("issueCertificates all", () => ev.issueCertificates(ID, ID));

const rf = await import("../../../src/services/referrals.service.js");
await run("creditChain", () => rf.creditChain(null, rf.DEFAULT_RULES));
await run("creditChain users", () => rf.creditChain([ID], rf.DEFAULT_RULES));
await run("awardMilestones", () => rf.awardMilestones(null, rf.DEFAULT_RULES));
await run("awardMilestones users", () => rf.awardMilestones([ID], rf.DEFAULT_RULES));
await run("uplineOf", () => rf.uplineOf(ID));
await run("summaryFor", () => rf.summaryFor(ID));
await run("branch", () => rf.branch(ID, ID));
await run("branch admin", () => rf.branch(ID));
await run("ledgerOf", () => rf.ledgerOf(ID, { forAdmin: true }));
await run("overview", () => rf.overview());
await run("adminDetail", () => rf.adminDetail(ID));
await run("roots", () => rf.roots());

const tm = await import("../../../src/services/teams.service.js");
await run("listBodies", () => tm.listBodies({ includeInactive: true }));
await run("listPlans", () => tm.listPlans({ includeInactive: true }));
await run("listDesignations", () => tm.listDesignations({ includeInactive: true }));
await run("availableDesignations", () => tm.availableDesignations(ID));
await run("paidBy", () => tm.paidBy(ID));
await run("membersUnder", () => tm.membersUnder(ID, { scope: "all", q: "x" }));
await run("membersUnder direct", () => tm.membersUnder(ID, { scope: "direct" }));
await run("myTeam", () => tm.myTeam(ID));
await run("listAppointments", () => tm.listAppointments({ status: "approved", team: "national", bodyId: ID }));
await run("balanceOf", () => tm.balanceOf(ID));

const ce = await import("../../../src/services/certificates.service.js");
await run("listTemplates", () => ce.listTemplates());
await run("saveTemplate new", () => ce.saveTemplate(null, { name: "T2", design: "royal", signatories: [], showQr: true }, ID));
await run("saveTemplate edit", () => ce.saveTemplate(ID, { name: "T3", signatories: [] }, ID));
await run("listTypes", () => ce.listTypes());
for (const rule of ["membership", "volunteer", "referrals"]) {
  globalThis.__rule = rule;
  await run(`eligible ${rule}`, () => ce.eligiblePeople(ID));
  await run(`issue ${rule}`, () => ce.issue({ typeId: ID, userIds: [ID], title: "x" }, ID));
}
globalThis.__rule = "manual";
await run("issue manual", () => ce.issue({ typeId: ID, userIds: [ID], title: "x" }, ID));
await run("listCertificates", () => ce.listCertificates({ status: "issued", typeId: ID, q: "x" }));
await run("verify", () => ce.verifyCertificate("SJ-2026-ABCDEFG"));
await run("certificatesOf", () => ce.certificatesOf(ID));

const sv = await import("../../../src/services/sevaActivities.service.js");
await run("listActivities public", () => sv.listActivities({ scope: "public" }));
await run("listActivities", () => sv.listActivities());
await run("saveActivity new", () => sv.saveActivity(null, { title: "S", category: "annadan", startsAt: now, points: 5, status: "open" }, ID));
await run("saveActivity edit", () => sv.saveActivity(ID, { title: "S2", capacity: 3 }, ID));
await run("mine", () => sv.mine(ID));
await run("participations", () => sv.listParticipations({ status: "waiting", activityId: ID, q: "x" }));
await run("participations status", () => sv.listParticipations({ status: "verified" }));

const au = await import("../../../src/services/audience.service.js");
for (const segment of [{ fee: "paid" }, { fee: "partial" }, { fee: "unpaid" }, { categories: ["artist"], profile: "incomplete" }, { registration: "none" }, { volunteer: "yes", interest: "annadan", verified: "yes" }, { teams: ["national"], designationIds: [ID], bodyId: ID }]) {
  await run("audience", () => au.audienceUserIds({ mode: "segment", segment }));
  await run("preview", () => au.audiencePreview({ mode: "segment", segment }));
}
await run("audience all", () => au.audienceUserIds({ mode: "all" }));
await run("audience users", () => au.audienceUserIds({ mode: "users", userIds: [ID] }));

const ov = await import("../../../src/services/overview.service.js");
await run("overviewFor", () => ov.overviewFor(ID));
await run("reviewsOf", () => ov.reviewsOf(ID));
console.log("harvested");
