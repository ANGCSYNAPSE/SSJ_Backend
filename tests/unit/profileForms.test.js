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
