// Devotee is the base role, held in full once the registration fee is paid. Art, posts and volunteering are only tags.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { resetDb } from "./support/fakeDatabase.mjs";

resetDb(() => []);
const { standingOf, standingOfOne } = await import("../../src/services/standing.service.js");
const { personDetails } = await import("../../src/services/places.service.js");
const { getRegistrationFee } = await import("../../src/config/plans.js");
const { clearSettingsCache } = await import("../../src/models/setting.model.js").catch(() => ({}));

const A = "00000000-0000-4000-8000-00000000000a";
let people;
let posts;
let registrations;
let details;
let fee;
beforeEach(async () => {
  clearSettingsCache?.();
  people = [{ id: A, role: "devotee", volunteer: false, paid: 0 }];
  posts = [];
  registrations = [];
  details = [];
  resetDb((q) => {
    if (q.startsWith("SELECT u.id, u.role::text")) return people;
    if (q.includes("FROM team_appointments a JOIN designations")) return posts;
    if (q.includes("FROM all_registrations")) return registrations;
    if (q.startsWith("SELECT u.id, u.location, u.mobile")) return details;
    return [];
  });
  fee = (await getRegistrationFee()).minimum;
});
const labels = (s) => s.tags.map((t) => t.label);

describe("a Devotee", () => {
  it("is someone who has paid the registration fee, and not before", async () => {
    assert.ok(fee > 0);
    assert.equal((await standingOfOne(A)).isDevotee, false);
    people[0].paid = fee - 1;
    assert.equal((await standingOfOne(A)).isDevotee, false);
    people[0].paid = fee;
    assert.equal((await standingOfOne(A)).isDevotee, true);
  });

  it("is never an admin account", async () => {
    Object.assign(people[0], { role: "admin", paid: fee });
    assert.equal((await standingOfOne(A)).isDevotee, false);
  });

  it("no one is made one by a tag: an artist with a post who has not paid is not a Devotee yet", async () => {
    registrations = [{ user_id: A, type: "musician" }];
    posts = [{ user_id: A, designation: "Chief", place: "Punjab" }];
    people[0].volunteer = true;
    const s = await standingOfOne(A);
    assert.equal(s.isDevotee, false);
    assert.deepEqual(labels(s), ["Chief, Punjab", "Musician", "Volunteer"]);
  });

  it("keeps every tag once the fee is paid", async () => {
    registrations = [{ user_id: A, type: "dancer" }, { user_id: A, type: "temple" }];
    posts = [{ user_id: A, designation: "Chief", place: "Punjab" }];
    people[0].paid = fee;
    const s = (await standingOf([A])).get(A);
    assert.equal(s.isDevotee, true);
    assert.deepEqual(s.tags, [
      { kind: "post", label: "Chief, Punjab" },
      { kind: "art", label: "Dancer" },
      { kind: "place", label: "Temple" },
    ]);
  });
});

describe("a person's card in the Team pages", () => {
  const row = (over = {}) => ({ id: A, location: "Delhi", mobile: "9876543210", shows_contact: false, is_volunteer: false, is_member: false, ...over });
  const card = async (over, who = { withPhone: true }) => ((details = [row(over)]), (await personDetails([A], who)).get(A));

  it("has the phone number only of someone who chose to show it, and only for a signed-in viewer", async () => {
    assert.equal((await card()).phone, null, "not chosen");
    assert.equal((await card({ shows_contact: null })).phone, null, "never asked");
    assert.equal((await card({ shows_contact: true })).phone, "9876543210");
    assert.equal((await card({ shows_contact: true }, {})).phone, null, "signed out");
  });

  it("says Volunteer for a volunteer, paid or not, and Devotee for everyone else; their art is a tag", async () => {
    assert.equal((await card()).kind, "Devotee");
    assert.equal((await card({ is_volunteer: true })).kind, "Volunteer");
    people[0].paid = fee;
    people[0].volunteer = true;
    registrations = [{ user_id: A, type: "artist" }];
    const c = await card({ is_volunteer: true });
    assert.equal(c.kind, "Volunteer");
    assert.deepEqual(c.tags, ["Artist"], "volunteering is not repeated as a tag");
  });
});
