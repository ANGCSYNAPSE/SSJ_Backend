// The team membership application: what a member may send, and how it is kept.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db, quietly, resetDb } from "./support/fakeDatabase.mjs";

const { request, accept, placeInTeam, readLevels, designationsByLevel } = await import("../../src/services/upgrades.service.js");
const { upgradeRequestSchema } = await import("../../src/validators/upgrades.validator.js");

const user = { id: "u1" };
const answers = { occupation: "Student", about: "A devotee of Baba Shyam.", why: "To serve the devotees here." };
const inserted = () => db.log.find((q) => q.text.startsWith("INSERT INTO member_upgrades"));
let keeps;

beforeEach(() => {
  resetDb(
    quietly((q) => {
      if (q.includes("information_schema")) return keeps ? [{ "?column?": 1 }] : [];
      if (q.startsWith("SELECT value FROM app_settings")) return [];
      if (q.startsWith("INSERT INTO member_upgrades")) return [{ id: "r1", status: "requested" }];
      if (q.startsWith("UPDATE member_upgrades")) return [{ id: "r1", user_id: "u1", status: "pending_payment", amount: 100, level_name: "State Member" }];
      if (q.startsWith("SELECT u.member_level")) return [{ member_level: null, paid: null }];
      return [];
    }),
  );
});

describe("before migration 079", () => {
  it("an older website's request still works", async () => {
    keeps = false;
    await request(user, { level: "state", area: "Rajasthan", designation: "President", note: "hello" });
    assert.ok(!inserted().text.includes("application"));
    assert.equal(inserted().params.length, 10);
  });
  it("answers that could not be kept are refused, not lost", async () => {
    keeps = false;
    await assert.rejects(request(user, { level: "state", area: "Rajasthan", designation: "President", application: answers }), /being updated/);
  });
});

describe("the application", () => {
  beforeEach(() => {
    keeps = true;
  });
  it("is kept with the post they asked for", async () => {
    await request(user, { level: "district", area: "Rajasthan › Sikar", designation: "Treasurer", application: answers });
    assert.deepEqual(JSON.parse(inserted().params[10]), { ...answers, requestedDesignation: "Treasurer", otherDesignation: false });
  });
  it("Other keeps the post in their words", async () => {
    await request(user, { level: "national", area: "India", designation: "Other", otherDesignation: "Media Coordinator", application: answers });
    assert.equal(inserted().params[5], "Media Coordinator");
    assert.equal(JSON.parse(inserted().params[10]).otherDesignation, true);
  });
  it("Other needs the post", () => assert.rejects(request(user, { level: "national", designation: "Other", application: answers }), /Write the designation/));
  it("a post that is not offered is refused", () => assert.rejects(request(user, { level: "state", area: "Goa", designation: "King" }), /Choose a designation/));
  it("every level needs its whole place", async () => {
    for (const [level, area] of [["state", undefined], ["district", "Goa"], ["town", "Goa › North Goa"], ["sector", "Goa › North Goa › Panaji"], ["village", "Goa › North Goa"]]) {
      await assert.rejects(request(user, { level, area, designation: "Member", application: answers }), /complete place/, level);
    }
    await request(user, { level: "sector", area: "Goa › North Goa › Panaji › Sector 1", designation: "Member", application: answers });
  });
  it("the team may give another post", async () => {
    await accept("r1", "admin", { amount: 100, designation: "Secretary" });
    assert.equal(db.log.find((q) => q.text.startsWith("UPDATE member_upgrades")).params[4], "Secretary");
  });
});

describe("the Management and International teams", () => {
  it("can be asked for, even with levels saved before them", async () => {
    resetDb(quietly((q) => (q.startsWith("SELECT value FROM app_settings") ? [{ value: { levels: [{ key: "state", name: "State Member", price: 5 }] } }] : [])));
    assert.deepEqual((await readLevels()).map((l) => l.key), ["state", "management", "international"]);
  });
  it("International needs a country; Management needs no place", async () => {
    keeps = true;
    await assert.rejects(request(user, { level: "international", designation: "Member", application: answers }), /coming soon/);
    await assert.rejects(request(user, { level: "management", designation: "Secretary", application: answers }), /coming soon/);
  });
  it("the post is taken in that team, not the National one", async () => {
    resetDb(
      quietly((q, params) => {
        if (q.startsWith("SELECT id FROM org_bodies WHERE team")) return [{ id: `root-${params[0]}` }];
        if (q.startsWith("SELECT id FROM org_bodies WHERE parent_id")) return [{ id: "nepal" }];
        if (q.startsWith("SELECT id FROM designations")) return [{ id: "d1" }];
        return [];
      }),
    );
    await placeInTeam({ id: "r1", user_id: "u1", level_key: "international", level_name: "International Member", area: "Nepal", designation: "Secretary" });
    const made = db.log.find((q) => q.text.startsWith("INSERT INTO team_appointments"));
    assert.equal(made.params[9], "international");
    assert.equal(made.params[1], "nepal");
  });
});

describe("the posts each level offers come from the Teams page", () => {
  const kept = [
    { name: "President", teams: ["national"], body_types: [] },
    { name: "Convener", teams: ["national"], body_types: ["Village"] },
    { name: "Coordinator", teams: ["international"], body_types: ["Country"] },
    { name: "Member", teams: ["national", "international", "management"], body_types: [] },
  ];
  const levels = ["national", "village", "international", "management"].map((key) => ({ key }));
  it("by team and kind of body", async () => {
    resetDb(quietly((q) => (q.startsWith("SELECT name, teams, body_types FROM designations") ? kept : [])));
    const by = await designationsByLevel(levels);
    assert.deepEqual(by.national, ["President", "Member"]);
    assert.deepEqual(by.village, ["President", "Convener", "Member"]);
    assert.deepEqual(by.international, ["Coordinator", "Member"]);
    assert.deepEqual(by.management, ["Member"]);
  });
  it("a level with nothing set keeps the usual list", async () => {
    resetDb(quietly(() => []));
    assert.ok((await designationsByLevel([{ key: "state" }])).state.includes("President"));
  });
  it("a post the admin did not open there is refused", async () => {
    keeps = true;
    resetDb(
      quietly((q) => {
        if (q.includes("information_schema")) return [{ "?column?": 1 }];
        if (q.startsWith("SELECT name, teams, body_types FROM designations")) return kept;
        if (q.startsWith("INSERT INTO member_upgrades")) return [{ id: "r1", status: "requested" }];
        return [];
      }),
    );
    await assert.rejects(request(user, { level: "national", designation: "Convener", application: answers }), /Choose a designation/);
    await request(user, { level: "village", area: "Rajasthan › Sikar › Aloda", designation: "Convener", application: answers });
  });
});

describe("what may be sent", () => {
  const ok = (body) => upgradeRequestSchema.safeParse({ level: "state", designation: "President", ...body }).success;
  it("takes the form, and an older request without it", () => {
    assert.ok(ok({ application: answers }));
    assert.ok(ok({ note: "hello" }));
  });
  it("needs the required answers", () => {
    for (const k of Object.keys(answers)) assert.ok(!ok({ application: { ...answers, [k]: "" } }), k);
    assert.ok(!ok({ application: { ...answers, extra: "x" } }));
  });
});
