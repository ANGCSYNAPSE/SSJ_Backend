// What the website and admin panel send for the newer features passes the server's checks, and what must be refused is.
// The "as sent" payloads were captured from the screens themselves while they were previewed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const events = await import("../../src/validators/events.validator.js");
const teams = await import("../../src/validators/teams.validator.js");
const certificates = await import("../../src/validators/certificates.validator.js");
const seva = await import("../../src/validators/seva.validator.js");
const notifications = await import("../../src/validators/notifications.validator.js");

const accepts = (schema, body) => {
  const r = schema.safeParse(body);
  assert.ok(r.success, r.success ? "" : JSON.stringify(r.error.issues));
};
const refuses = (schema, body) => assert.equal(schema.safeParse(body).success, false);
const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "11111111-1111-4111-8111-111111111112";
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

describe("events", () => {
  const event = {
    title: "Test", description: "<p>x</p>", location: "Khatu", venueAddress: "Shyam Kund Road", state: "Rajasthan", city: "Sikar", area: "Khatu",
    startDate: "2026-12-14T13:30:00.000Z", endDate: "2026-12-14T17:30:00.000Z", type: "Bhajan", registrationLimit: 50, registrationOpensAt: null,
    registrationClosesAt: "2026-12-13T15:30:00.000Z", allowAttendees: true, approvalMode: "manual", volunteersNeeded: 10, artistsNeeded: 3, eligibility: "18+",
    instructions: "a", gallery: ["/uploads/x.jpg"], customFields: [{ label: "Parking", value: "Free" }], certificateRule: "participated", reviewsEnabled: true,
    audience: ["all"], publishAt: null, organizerName: "S", contactNumber: "7", image: "http://x/y.png", slug: "test-x", metaTitle: null, metaDescription: null,
    focusKeywords: [], isIndexed: true, status: "published",
  };
  it("the admin event form, created and edited", () => {
    accepts(events.createEventSchema, event);
    accepts(events.updateEventSchema, event);
  });
  it("an event for team members (by team, designation and body); an empty team choice is refused", () => {
    accepts(events.updateEventSchema, { audience: ["team", "volunteers"], audienceTeam: { teams: ["national"], designationIds: [ID], bodyId: ID2 } });
    accepts(events.updateEventSchema, { audience: ["all"], audienceTeam: null });
    refuses(events.updateEventSchema, { audience: ["team"], audienceTeam: { teams: [], designationIds: [], bodyId: null } });
    refuses(events.updateEventSchema, { audienceTeam: { teams: ["galaxy"] } });
  });
  it("cancelling with a reason; joining as an artist; a review", () => {
    accepts(events.updateEventSchema, { status: "cancelled", cancelReason: "Rain" });
    accepts(events.joinEventSchema, { role: "artist", note: "hi", performanceType: "Bhajan" });
    accepts(events.reviewSchema, { rating: 5, body: "ok" });
  });
});

describe("teams", () => {
  const reg = (x) => teams.registerSchema.safeParse({ bodyId: ID, designationId: ID2, ...x });
  it("manual registration needs a person; a new person can be complimentary", () => {
    assert.equal(reg({}).success, false);
    assert.ok(reg({ person: { fullName: "Ram Lal", email: "r@example.com", mobile: "9876543210" }, complimentaryReason: "Founding trustee" }).success);
  });
  it("paid and complimentary together are refused", () => {
    assert.equal(reg({ userId: ID, payment: { amount: 100, method: "cash" }, complimentaryReason: "both at once" }).success, false);
  });
  it("applying needs consent", () => {
    refuses(teams.applySchema, { bodyId: ID, designationId: ID2 });
  });
});

describe("certificates", () => {
  const signatory = { name: { en: "Rajendra Prasad Sharma" }, title: { en: "Chairman, Shyam Jagat" }, signatureUrl: null };
  const template = { name: "Shyam Classic", design: "shyam", backgroundUrl: null, logoUrl: null, showLogo: true, showSeal: true, showQr: true, signatories: [signatory], isDefault: true, isActive: true };
  const texts = { en: { title: "CERTIFICATE", subtitle: "OF RECOGNITION", presented: "THIS CERTIFICATE IS PROUDLY PRESENTED TO", body: "In recognition of {title}." } };

  it("issuing (as sent), and with every option", () => {
    accepts(certificates.issueSchema, { typeId: ID, userIds: [ID2], title: "organising the Ekadashi bhajan sandhya" });
    accepts(certificates.issueSchema, { typeId: ID, userIds: [ID2], title: "x", titles: { en: "x", hi: "य" }, date: "2026-12-01", templateId: ID, lang: "hi", override: "Team decision at meeting" });
  });
  it("issuing to nobody, or overriding the rule without a real reason, is refused", () => {
    refuses(certificates.issueSchema, { typeId: ID, userIds: [] });
    refuses(certificates.issueSchema, { typeId: ID, userIds: [ID2], override: "no" });
  });
  it("templates: created, edited, made default, with uploads", () => {
    accepts(certificates.templateSchema, template);
    const { isActive: _, ...edit } = template;
    accepts(certificates.updateTemplateSchema, edit);
    accepts(certificates.updateTemplateSchema, { isDefault: true });
    accepts(certificates.templateSchema, { ...template, backgroundUrl: "https://res.cloudinary.com/x/a.png", signatories: [{ ...signatory, signatureUrl: "https://res.cloudinary.com/x/s.png" }] });
  });
  it("templates: at most three signatories, each named in English, and a known design", () => {
    refuses(certificates.templateSchema, { ...template, signatories: Array(4).fill(signatory) });
    refuses(certificates.templateSchema, { ...template, signatories: [{ name: { hi: "अ" }, title: { en: "B" } }] });
    refuses(certificates.templateSchema, { ...template, design: "neon" });
  });
  it("types: a new one, a built-in one edited; English words are required", () => {
    accepts(certificates.typeSchema, { names: { en: "Bhajan Award" }, category: "special", rule: "manual", ruleValue: null, texts, templateId: null, requiresApproval: false, isActive: true, sortOrder: 130, description: null });
    accepts(certificates.updateTypeSchema, { names: { en: "National Team Certificate", hi: "राष्ट्रीय" }, ruleValue: null, texts: { ...texts, hi: { title: "नियुक्ति पत्र", subtitle: "", presented: "", body: "" } }, templateId: ID, requiresApproval: true, isActive: true, sortOrder: 100, description: null });
    refuses(certificates.typeSchema, { names: { en: "X" }, category: "special", texts: { hi: texts.en } });
  });
  it("languages (each once), reissue, names, the list's filters", () => {
    accepts(certificates.languagesSchema, { languages: [{ code: "en", name: "English" }, { code: "hi", name: "हिन्दी" }, { code: "mr", name: "मराठी" }] });
    refuses(certificates.languagesSchema, { languages: [{ code: "en", name: "English" }, { code: "en", name: "E" }] });
    accepts(certificates.reissueSchema, { reason: "New template", templateId: ID, lang: "hi" });
    accepts(certificates.namesSchema, { names: { hi: "टेस्ट भक्त कुमार" } });
    accepts(certificates.namesSchema, { names: { hi: "" } });
    accepts(certificates.listQuerySchema, { status: "pending", limit: "50" });
  });
});

describe("seva activities", () => {
  const activity = {
    title: "Gau seva at Shri Shyam Gaushala", category: "annadan", description: null, location: null, city: null, startsAt: "2026-12-20T01:30:00.000Z",
    endsAt: null, capacity: null, points: 10, givesCertificate: true, imageUrl: null, contact: null, status: "open", announce: "volunteers",
  };
  const report = { title: "Fed the cows", category: "gaushala", location: null, sevaDate: today(), hours: null, description: "Fed forty cows at the gaushala in Sikar.", photos: [] };

  it("the admin's new activity (as sent), and an edit", () => {
    accepts(seva.activitySchema, activity);
    const { announce: _, ...edit } = activity;
    accepts(seva.updateActivitySchema, edit);
  });
  it("an activity ending before it starts, or of an unknown kind, is refused", () => {
    refuses(seva.activitySchema, { ...activity, endsAt: "2026-12-19T00:00:00.000Z" });
    refuses(seva.activitySchema, { ...activity, category: "Food Seva!" });
  });
  it("a report from the website (as sent), and with photos and hours", () => {
    accepts(seva.reportSchema, report);
    accepts(seva.reportSchema, { ...report, hours: 3.5, location: "Sikar", photos: ["https://res.cloudinary.com/x/a.jpg"] });
  });
  it("a report in the future, over a year old, or with six photos is refused", () => {
    refuses(seva.reportSchema, { ...report, sevaDate: "2099-01-01" });
    refuses(seva.reportSchema, { ...report, sevaDate: "2024-01-01" });
    refuses(seva.reportSchema, { ...report, photos: Array(6).fill("https://x.com/a.jpg") });
  });
  it("verifying (as sent), with defaults, and the waiting list", () => {
    accepts(seva.verifySchema, { ids: [ID], points: 15, certificate: true });
    accepts(seva.verifySchema, { ids: [ID] });
    accepts(seva.participationQuerySchema, { status: "waiting", limit: "500" });
    accepts(seva.joinSchema, {});
  });
});

describe("admin message audiences", () => {
  it("team, designation and body together (as sent); team only; volunteers only", () => {
    accepts(notifications.audiencePreviewSchema, { audience: { mode: "segment", segment: { teams: ["national"], designationIds: [ID], bodyId: ID2 } } });
    accepts(notifications.audiencePreviewSchema, { audience: { mode: "segment", segment: { teams: ["national"] } } });
    accepts(notifications.audiencePreviewSchema, { audience: { mode: "segment", segment: { volunteer: "yes" } } });
  });
  it("an unknown team, or a segment with no filter, is refused", () => {
    refuses(notifications.audiencePreviewSchema, { audience: { mode: "segment", segment: { teams: ["galaxy"] } } });
    refuses(notifications.audiencePreviewSchema, { audience: { mode: "segment", segment: {} } });
  });
});
