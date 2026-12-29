import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rangeOk, SEVA_SLOTS, timeWords } from "../../src/services/sevaSchedule.service.js";
import { createDonationOrderSchema, scheduleSevaSchema, sevaSlotsSchema } from "../../src/validators/donations.validator.js";

describe("seva times", () => {
  it("accepts a range whose start is before its end", () => {
    assert.equal(rangeOk("12:00-15:00"), true);
    assert.equal(rangeOk("15:00-12:00"), false);
    assert.equal(rangeOk("25:00-26:00"), false);
    assert.equal(rangeOk("noon"), false);
    for (const slot of SEVA_SLOTS) assert.equal(rangeOk(slot), true);
  });

  it("says a range in words", () => {
    assert.equal(timeWords("06:00-09:30"), "6:00 am – 9:30 am");
    assert.equal(timeWords("12:00-15:00"), "12:00 pm – 3:00 pm");
    assert.equal(timeWords("any"), "any time of the day");
  });

  it("lets a devotee ask for any time, and the team set any range", () => {
    const base = { amount: 101, cause: "Annadan Seva", donorName: "Test Devotee", preferredDate: "2027-01-05" };
    assert.equal(createDonationOrderSchema.safeParse({ ...base, preferredTime: "any" }).success, true);
    assert.equal(createDonationOrderSchema.safeParse({ ...base, preferredTime: "09:00-12:00" }).success, true);
    assert.equal(createDonationOrderSchema.safeParse({ ...base, preferredTime: "evening" }).success, false);
    assert.equal(scheduleSevaSchema.safeParse({ date: "2027-01-06", time: "10:30-11:15" }).success, true);
    assert.equal(scheduleSevaSchema.safeParse({ date: "2027-01-06", time: "11:15-10:30" }).success, false);
  });

  it("takes the team's slots, with no two at the same time", () => {
    const ok = sevaSlotsSchema.safeParse({ slots: [{ time: "07:00-08:30", label: "Bhog", capacity: 5 }] });
    assert.equal(ok.success, true);
    assert.equal(sevaSlotsSchema.safeParse({ slots: [{ time: "07:00-08:30" }, { time: "07:00-08:30" }] }).success, false);
    assert.equal(sevaSlotsSchema.safeParse({ slots: [{ time: "09:00-08:00" }] }).success, false);
    assert.equal(sevaSlotsSchema.safeParse({ slots: [] }).success, true);
  });
});
