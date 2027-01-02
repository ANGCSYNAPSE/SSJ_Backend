// An artist's Book form (their own questions, checked) and where a like or an enquiry came from.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { answersFor } from "../../src/routes/artistEnquiries.routes.js";
import { clientOf } from "../../src/utils/client.js";
import { profileUpdateSchema } from "../../src/validators/profiles.validator.js";

describe("an artist's booking questions", () => {
  const questions = [
    { label: "Type of event", type: "choice", options: ["Jagran", "Kirtan"], required: true },
    { label: "Expected audience", type: "number", required: false },
    { label: "Anything else", type: "long", required: false },
  ];

  it("keep each answer beside its question, and drop the blank ones", () => {
    assert.deepEqual(answersFor(questions, ["Jagran", "", "  Evening  "]), [
      { question: "Type of event", answer: "Jagran" },
      { question: "Anything else", answer: "Evening" },
    ]);
  });
  it("ask for a required answer", () => {
    assert.throws(() => answersFor(questions, ["", "200"]), /Type of event/);
  });
  it("accept only the artist's choices and numbers where a number is asked", () => {
    assert.throws(() => answersFor(questions, ["Wedding"]), /Choose an answer/);
    assert.throws(() => answersFor(questions, ["Kirtan", "lots"]), /must be a number/);
  });
  it("ignore answers to questions the form does not ask", () => {
    assert.deepEqual(answersFor([], ["x", "y"]), []);
  });
  it("are saved with the registration, up to four", () => {
    const schema = profileUpdateSchema("artist");
    const ok = schema.safeParse({ bookingForm: [{ label: "Budget", type: "number" }] });
    assert.equal(ok.success, true);
    assert.equal(ok.data.bookingForm[0].required, false);
    const five = Array.from({ length: 5 }, (_, i) => ({ label: `Question ${i}`, type: "text" }));
    assert.equal(schema.safeParse({ bookingForm: five }).success, false);
  });
});

describe("where a request came from", () => {
  it("is the visitor's own address that the website's host put first, with their place", () => {
    const place = clientOf({ ip: "76.76.21.1", headers: { "x-forwarded-for": "49.36.10.20, 76.76.21.1", "x-vercel-ip-city": "New%20Delhi", "x-vercel-ip-country-region": "DL", "x-vercel-ip-country": "IN" } });
    assert.deepEqual(place, { ip: "49.36.10.20", city: "New Delhi", region: "DL", country: "IN" });
  });
  it("falls back to the connection's address, with no place", () => {
    assert.deepEqual(clientOf({ ip: "10.0.0.5", headers: {} }), { ip: "10.0.0.5", city: null, region: null, country: null });
  });
});
