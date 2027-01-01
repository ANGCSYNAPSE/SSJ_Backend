import { test } from "node:test";
import assert from "node:assert/strict";
import { formSchema, snapshot, submissionSchema } from "../../src/services/profileForms.js";

const form = {
  name: "Sound", revision: 2, active: true, position: 1, description: "",
  fields: [
    { type: "section", label: "Services" },
    { type: "checks", label: "Equipment", options: ["PA", "Mixer"], required: true },
    { type: "events", label: "Events" },
    { type: "photos", label: "Photos" },
  ],
};
const input = { revision: 2, answers: [null, ["Mixer"], [{ name: "Jagran", date: "2027-03-10", place: "Delhi" }], null] };

test("profile requests preserve questions and default to no media consent", () => {
  const saved = snapshot(formSchema.parse(form), submissionSchema.parse(input));
  assert.deepEqual(saved.answers, input.answers);
  assert.equal(saved.shareMedia, false);
  assert.deepEqual(saved.fields, form.fields);
});

test("rejects stale forms, missing answers and unlisted choices", () => {
  assert.throws(() => snapshot(form, { ...input, revision: 1 }));
  for (const answer of [null, [], ["Other"], ["PA","PA"]]) {
    assert.throws(() => snapshot(form, { ...input, answers: [null, answer, null, null] }));
  }
  assert.throws(() => snapshot(form, { ...input, answers: [null, ["PA"], null, ["javascript:alert()"]] }));
  assert.throws(() => snapshot(form, { ...input, answers: [null, ["PA"], [{ name: "Event" }], null] }));
});

test("choice fields need distinct options", () => {
  assert.equal(formSchema.safeParse({ ...form, fields: [{ type: "choice", label: "Region", options: ["Delhi","Delhi"] }] }).success, false);
});

test("artist directory exposes booked times without private answers or unapproved media", async () => {
  const { artistListing } = await import("../../src/services/profileForms.js");
  const fields = [{ type: "bookings", label: "Booked" }, { type: "photos", label: "Photos" }, {type: "text", label: "Notes"}];
  const booking = { date: "2028-03-04", start: "12:00", end: "15:00" };
  const submission = snapshot({ revision: 1, fields }, { revision: 1, answers: [[booking], ["https://example.org/file.jpg"], "private"], shareMedia: false });
  const listing = artistListing({ submission, role: "Sound" });
  assert.deepEqual(listing.bookings, [booking]);
  assert.deepEqual(listing.workFiles, []);
  assert.equal(JSON.stringify(listing).includes("private"), false);
  assert.throws(() => snapshot({ revision: 1, fields }, { revision: 1, answers: [[{ ...booking, end: "11:00" }], null, null] }));
});

test("the Role Manager takes a look, kinds and show switches, and refuses unknown ones", async () => {
  const { roleCard, DEFAULT_SHOWCASE } = await import("../../src/services/profileForms.js");
  const look = { icon: "mic", theme: "stage", role_group: "artists", name_hi: "गायक", subtypes: ["Bhajan singer", "Kirtan singer"], showcase: { ...DEFAULT_SHOWCASE, photos: 4 } };
  assert.equal(formSchema.safeParse({ ...form, ...look }).success, true);
  assert.equal(formSchema.safeParse({ ...form, icon: "rocket" }).success, false);
  assert.equal(formSchema.safeParse({ ...form, theme: "neon" }).success, false);
  assert.equal(formSchema.safeParse({ ...form, subtypes: ["Bhajan", "bhajan"] }).success, false);
  assert.equal(formSchema.safeParse({ ...form, showcase: { ...DEFAULT_SHOWCASE, clips: 99 } }).success, false);
  // a role saved before migration 090 still has a look
  const card = roleCard({ id: "x", name: "Sound", artist_group: true, position: 3 });
  assert.equal(card.icon, "sparkles");
  assert.equal(card.group, "artists");
  assert.deepEqual(card.subtypes, []);
  assert.equal(card.showcase.photos, 2);
});

test("a showcase keeps the role's kinds and limits, gives items ids, and the public sees only what is allowed", async () => {
  const { showcaseOf, publicShowcase, DEFAULT_SHOWCASE } = await import("../../src/services/profileForms.js");
  const role = { ...form, subtypes: ["Bhajan singer", "Kirtan singer"], showcase: { ...DEFAULT_SHOWCASE } };
  const sent = {
    kinds: ["bhajan singer", "Rock star"],
    events: [{ when: "upcoming", name: "Jagran", date: "2027-03-10", place: "Khatu" }, { when: "past", name: "Sandhya", date: "2026-02-01", place: "Jaipur" }],
    photos: [{ url: "https://media.example/a.jpg" }, { url: "https://media.example/b.jpg" }],
    videos: [{ url: "https://www.youtube.com/watch?v=abc" }],
    socials: { youtube: "https://youtube.com/@me", instagram: "" },
  };
  const s = showcaseOf(role, sent);
  assert.deepEqual(s.kinds, ["Bhajan singer"]);
  assert.equal(s.events[0].name, "Sandhya"); // in date order
  assert.ok(s.photos.every((p) => p.id && p.hidden === false));
  assert.deepEqual(s.socials, { youtube: "https://youtube.com/@me" });
  assert.throws(() => showcaseOf(role, { ...sent, kinds: [] }), /at least one kind/);
  assert.throws(() => showcaseOf(role, { ...sent, photos: [...sent.photos, { url: "https://media.example/c.jpg" }] }), /up to 2 photos/);
  assert.throws(() => showcaseOf(role, { ...sent, socials: { website: "http://plain.example" } }));

  s.events[0].hidden = true;
  s.hiddenSocials = ["youtube"];
  const seen = publicShowcase(s, false, role.showcase);
  assert.equal(seen.events.length, 1);
  assert.equal("hidden" in seen.events[0], false);
  assert.deepEqual(seen.photos, []); // no consent, no media
  assert.deepEqual(seen.socials, {});
  assert.equal(publicShowcase(s, true, { ...role.showcase, gallery: false }).photos.length, 0);
  assert.equal(publicShowcase(s, true, role.showcase).photos.length, 2);
});

test("a form's own events and gallery questions are not asked twice when the showcase asks them", () => {
  const role = { ...form, fields: [{ type: "events", label: "Events", required: true }], revision: 3 };
  const saved = snapshot(role, { revision: 3, answers: [null], shareMedia: true, showcase: { events: [] } });
  assert.deepEqual(saved.answers, [null]);
  assert.throws(() => snapshot(role, { revision: 3, answers: [null], shareMedia: true }), /Please complete/);
});

test("a public artist carries their place, story, kinds and role look, and older event answers", async () => {
  const { artistListing } = await import("../../src/services/profileForms.js");
  const fields = [{ type: "state", label: "State" }, { type: "city", label: "City" }, { type: "textarea", label: "Full address" }, { type: "textarea", label: "About you" }, { type: "events", label: "Events" }, { type: "tel", label: "Phone" }];
  const submission = {
    fields, shareMedia: false,
    answers: ["Rajasthan", "Jaipur", "12 Temple Road", "  Singing since 2010  ", [{ name: "Jagran", date: "2020-01-05", place: "Khatu" }], "+91 99999 99999"],
    showcase: { kinds: ["Bhajan singer"], events: [], photos: [], videos: [], socials: {}, playlist: [], achievements: [] },
  };
  const row = { id: "r1", form_id: "f1", role: "Singer", role_group: "artists", icon: "mic", theme: "stage", submission };
  const listing = artistListing(row);
  assert.equal(listing.state, "Rajasthan");
  assert.equal(listing.city, "Jaipur");
  assert.equal(listing.bio, "Singing since 2010");
  assert.deepEqual(listing.kinds, ["Bhajan singer"]);
  assert.equal(listing.roleId, "f1");
  assert.equal(listing.showcase.events[0].when, "past");
  assert.equal(JSON.stringify(listing).includes("99999"), false); // never their phone
  assert.equal(JSON.stringify(listing).includes("Temple Road"), false); // nor their address

  submission.showcase.events = [{ id: "e1", when: "upcoming", name: "Mela", date: "2030-03-01", place: "Khatu", poster: "/uploads/p.jpg" }];
  assert.equal("poster" in artistListing(row).showcase.events[0], false); // no consent, no poster
});

test("approved page changes keep what the team hid, and start new items shown", async () => {
  const { carryHidden } = await import("../../src/services/profileForms.js");
  const live = {
    events: [{ id: "a", name: "Jagran", date: "2026-01-01", place: "Khatu", hidden: true }],
    photos: [{ id: "p", url: "https://m.example/1.jpg", hidden: true }, { id: "q", url: "https://m.example/2.jpg", hidden: false }],
    videos: [], playlist: [], achievements: [],
    socials: { youtube: "https://youtube.com/@a", instagram: "https://instagram.com/a" },
    hiddenSocials: ["youtube", "instagram"],
  };
  const draft = {
    kinds: [], videos: [], playlist: [], achievements: [], sentAt: "x",
    events: [{ id: "n1", name: "jagran", date: "2026-01-01", place: "khatu", hidden: false }, { id: "n2", name: "Mela", date: "2027-03-01", place: "Khatu", hidden: false }],
    photos: [{ id: "n3", url: "https://m.example/1.jpg", hidden: false }, { id: "n4", url: "https://m.example/3.jpg", hidden: false }],
    socials: { youtube: "https://youtube.com/@a", instagram: "https://instagram.com/new" },
  };
  const out = carryHidden(draft, live);
  assert.deepEqual(out.events.map((e) => e.hidden), [true, false]);
  assert.deepEqual(out.photos.map((p) => p.hidden), [true, false]);
  assert.deepEqual(out.hiddenSocials, ["youtube"]); // the changed Instagram link is looked at afresh
  assert.equal("sentAt" in out, false);
});

test("a cover and tagline are kept, and the cover shows only with consent", async () => {
  const { showcaseOf, publicShowcase } = await import("../../src/services/profileForms.js");
  const form = { subtypes: [], showcase: {} };
  const s = showcaseOf(form, { cover: "https://media.shyamjagat.com/registrations/cover.jpg", tagline: "Bhajan singer from Delhi" });
  assert.equal(s.cover, "https://media.shyamjagat.com/registrations/cover.jpg");
  assert.equal(s.tagline, "Bhajan singer from Delhi");
  assert.equal(publicShowcase(s, true).cover, s.cover);
  assert.equal(publicShowcase(s, false).cover, undefined);
  const p = showcaseOf(form, { photo: "https://media.shyamjagat.com/registrations/me.jpg" });
  assert.equal(publicShowcase(p, true).photo, p.photo);
  assert.equal(publicShowcase(p, false).photo, undefined);
  assert.equal(publicShowcase(s, false).tagline, "Bhajan singer from Delhi");
  assert.equal(showcaseOf(form, {}).cover, undefined);
});

test("an artist added by the team (no answers yet) still makes a public listing", async () => {
  const { artistListing, showcaseOf } = await import("../../src/services/profileForms.js");
  const form = { subtypes: ["Bhajan singer"], showcase: {} };
  const row = { id: "a", full_name: "Ram", role: "Singer", form_id: "f", role_group: "artists", submission: { fields: [], answers: [], shareMedia: false, addedByTeam: true, showcase: showcaseOf(form, { kinds: ["Bhajan singer"], tagline: "Bhajan singer" }) } };
  const l = artistListing(row);
  assert.equal(l.ownerName, "Ram");
  assert.deepEqual(l.kinds, ["Bhajan singer"]);
  assert.equal(l.showcase.tagline, "Bhajan singer");
  assert.equal(l.profilePhoto, undefined);
});
