import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertSevaAvailability, overlapsBooking, publicCalendar, bookedDays, rangeOk, scheduleSeva, SEVA_SLOTS, sevaDayOf, timeWords } from "../../src/services/sevaSchedule.service.js";
import { createDonationOrderSchema, scheduleSevaSchema, sevaSlotsSchema } from "../../src/validators/donations.validator.js";

import { activitySchema } from "../../src/validators/seva.validator.js";
import { saveActivity } from "../../src/services/sevaActivities.service.js";
import { resetDb } from "./support/fakeDatabase.mjs";

const futureDay = (offset) => new Date(Date.now() + offset * 86400000 + 330 * 60000).toISOString().slice(0, 10);
const nextHundredDays = () => Array.from({ length: 100 }, (_, index) => futureDay(index + 1));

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
    const base = { amount: 101, cause: "Annadan Seva", donorName: "Test Devotee", preferredDate: futureDay(1) };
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


describe("multi-day seva", () => {
  it("accepts a 100-day request with a different time and rejects malformed ranges", () => {
    const dates = nextHundredDays();
    const order = { amount: 101, cause: "Annadan Seva", donorName: "Test Devotee", sevaType: "annadan", preferredDates: dates, preferredTime: "15:00-18:00" };
    assert.equal(createDonationOrderSchema.safeParse(order).success, true);
    assert.equal(createDonationOrderSchema.safeParse({ ...order, preferredDates: [dates[0], dates[0]] }).success, false);
    assert.equal(createDonationOrderSchema.safeParse({ ...order, preferredDates: [dates[0], futureDay(367)] }).success, false);
    assert.equal(createDonationOrderSchema.safeParse({ ...order, preferredDates: ["2099-02-30"] }).success, false);
    assert.equal(createDonationOrderSchema.safeParse({ ...order, preferredDates: [futureDay(-1)] }).success, false);
  });

  it("stores a 100-day activity with the last day's end at 3 pm IST", async () => {
    const id = "series";
    const input = activitySchema.parse({
      category: "annadan", title: "Daily Annadan", startsAt: "2027-01-01T00:00:00+05:30",
      recurrence: { frequency: "daily", occurrences: 100, time: "12:00-15:00" },
    });
    let saved;
    resetDb((query, params) => {
      if (query.startsWith("INSERT INTO seva_activities")) {
        const columns = query.match(/seva_activities \(([^)]+)\)/)[1].split(", ");
        saved = Object.fromEntries(columns.map((column, index) => [column, params[index]]));
        return [{ id }];
      }
      if (query.includes("FROM seva_activities")) return [{ id, ...saved, recurrence: JSON.parse(saved.recurrence) }];
      if (query.startsWith("INSERT INTO audit_logs")) return [];
      throw new Error(query);
    });
    const activity = await saveActivity(null, input, "admin");
    assert.equal(activity.startsAt, "2027-01-01T06:30:00.000Z");
    assert.equal(activity.endsAt, "2027-04-10T09:30:00.000Z");
    assert.deepEqual(activity.recurrence, input.recurrence);
  });

  it("merges activity reservations and donation requests into the same calendar day", async () => {
    resetDb((query, params) => {
      assert.deepEqual(params, ["annadan", "2027-02-01", 28]);
      if (query.includes("FROM donations")) return [{ day: "2027-02-02", time: "12:00-15:00", confirmed: false, n: 2 }];
      if (query.includes("FROM seva_activities")) return [{ day: "2027-02-02", time: "12:00-15:00", confirmed: true, n: 1 }];
      throw new Error(query);
    });
    assert.deepEqual(await bookedDays("annadan", "2027-02-01", 28), [{
      date: "2027-02-02", confirmed: 1, requested: 2, times: { "12:00-15:00": { confirmed: 1, requested: 2 } },
    }]);
  });

  it("saves every approved day and returns the schedule to the devotee", async () => {
    const dates = nextHundredDays();
    const time = "12:00-15:00";
    resetDb((query, params) => {
      if (query.startsWith("UPDATE donations")) {
        assert.equal(params[1], dates[0]);
        assert.deepEqual(JSON.parse(params[2]), dates);
        return [{ id: "seva", scheduled_date: params[1], scheduled_dates: JSON.parse(params[2]), scheduled_time: params[3], schedule_status: "scheduled" }];
      }
      if (query.startsWith("INSERT INTO audit_logs")) return [];
      throw new Error(query);
    });
    const { seva } = await scheduleSeva("seva", { dates: [...dates].reverse(), time }, "admin");
    assert.deepEqual(sevaDayOf(seva), { date: dates[0], dates, time, scheduled: true, note: null });
  });
});

describe("public seva calendar", () => {
  it("includes one-off activities and paid requests, keeping private details out and using approved dates", async () => {
    resetDb((query, params) => {
      if (query.includes("FROM seva_activities")) {
        assert.deepEqual(params, ["2028-02-01", "2028-02-29"]);
        assert.match(query, /status IN \('open', 'closed'\)/);
        return [{ title: "Langar", seva_by: "Temple", first: "2028-02-02", last: "2028-02-02", start_time: "12:00" }];
      }
      assert.deepEqual(params, ["2028-02-01", "2028-02-29", false]);
      assert.match(query, /ELSE show_on_site END/);
      return [
        { seva_type: "your-choice", anonymous: true, donor_name: "Private", message: "Seva wish: Secret", preferred_date: "2028-02-29" },
        { seva_type: "annadan", cause: "Lunch", donor_name: "Asha", schedule_status: "scheduled", preferred_date: "2028-02-01",
          scheduled_date: "2028-02-04", scheduled_dates: ["2028-02-04", "2028-02-07", "2028-03-01"], scheduled_time: "12:00-15:00" },
      ];
    });
    const result = await publicCalendar("2028-02-01", 29);
    assert.equal(result.length, 3);
    assert.equal(result[0].by, "Temple");
    assert.equal(result[0].time, "12:00");
    assert.deepEqual(result[1].dates, ["2028-02-04", "2028-02-07"]);
    assert.equal(result[1].confirmed, true);
    assert.equal(result[2].confirmed, false);
    assert.equal(result[2].by, "Anonymous");
    assert.doesNotMatch(JSON.stringify(result), /Private|Secret/);
  });
});

describe("seva time conflicts", () => {
  const series = { first: "2027-01-01", last: "2027-04-10", daily: true, time: "12:00-15:00" };
  it("allows adjacent time windows and stops blocking after the last occurrence", () => {
    assert.equal(overlapsBooking(series, "2027-01-10", "09:00-12:00"), false);
    assert.equal(overlapsBooking(series, "2027-01-10", "10:00-12:00"), false);
    assert.equal(overlapsBooking(series, "2027-01-10", "15:00-16:00"), false);
    assert.equal(overlapsBooking(series, "2027-04-10", "11:00-13:00"), true);
    assert.equal(overlapsBooking(series, "2027-04-11", "12:00-15:00"), false);
  });

  it("checks every selected date, including conflicts from private confirmed bookings", async () => {
    resetDb((query, params) => {
      if (query.includes("FROM seva_activities")) return [];
      assert.deepEqual(params, ["2027-01-01", "2027-01-10", true]);
      return [{ seva_type: "annadan", schedule_status: "scheduled", scheduled_date: "2027-01-10", scheduled_time: "12:00-15:00" }];
    });
    await assertSevaAvailability(["2027-01-01", "2027-01-10"], "10:00-12:00");
    await assert.rejects(assertSevaAvailability(["2027-01-01", "2027-01-10"], "11:00-13:00"), /10 January 2027/);
  });
});
