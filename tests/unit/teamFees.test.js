// Team fees (Phases 4–5): what someone owes, how each payment is allocated, and the price of a designation change.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { resetDb } from "./support/fakeDatabase.mjs";

const { quote } = await import("../../src/services/teams.service.js");
const { allocate, changeQuote } = await import("../../src/services/teamPayments.service.js");

/** What the fee code reads: rules, volunteer status, fees held, payments made, and designations by id. */
let state;
function answer(q, params) {
  if (q.startsWith("SELECT value FROM app_settings")) return state.rules ? [{ value: state.rules }] : [];
  if (q.includes("FROM volunteers")) return state.volunteer ? [{ "?column?": 1 }] : [];
  if (q.includes("AS plan_fee") && q.includes("AS designations")) return [{ plan_fee: state.heldPlanFee, designations: state.held }];
  if (q.includes("AS joining")) return [{ joining: state.joining, recorded: state.recorded }];
  if (q.startsWith("SELECT * FROM designations WHERE id")) return [state.designations[params[0]]];
  if (q.startsWith("SELECT * FROM membership_plans WHERE id")) return state.plans?.[params[0]] ? [state.plans[params[0]]] : [];
  throw new Error(`unexpected query: ${q.slice(0, 90)}`);
}

beforeEach(() => {
  state = { volunteer: false, heldPlanFee: 0, held: 0, joining: 0, recorded: 0, rules: null, designations: {}, plans: {} };
  resetDb(answer);
});

const president = { name: "President", fee: 5100 };
const sadasya = { slug: "sadasya", name: "Sadasya", fee: 0 };
const karyakarta = { slug: "karyakarta", name: "Karyakarta", fee: 11000 };

describe("what someone owes (owed = dearest membership + designation fees − verified payments)", () => {
  it("counts the ₹1,100 joining fee: President ₹5,100 → ₹4,000 due, shown in the breakdown", async () => {
    state.joining = 1100;
    const q = await quote({ userId: "u", designation: president, plan: sadasya });
    assert.equal(q.due, 4000);
    assert.ok(q.lines.some((l) => l.key === "paid" && l.amount === -1100));
  });

  it("never counts a payment twice: after paying for President, Treasurer ₹2,100 costs ₹2,100", async () => {
    Object.assign(state, { joining: 1100, held: 5100, recorded: 4000 });
    const q = await quote({ userId: "u", designation: { name: "Treasurer", fee: 2100 }, plan: null });
    assert.equal(q.due, 2100);
  });

  it("membership category: Karyakarta ₹11,000 with ₹1,100 paid → ₹9,900", async () => {
    state.joining = 1100;
    const q = await quote({ userId: "u", designation: { name: "Member", fee: 0 }, plan: karyakarta });
    assert.equal(q.due, 9900);
  });

  it("the dearest category held counts: choosing a cheaper one owes nothing (and refunds nothing)", async () => {
    Object.assign(state, { joining: 1100, heldPlanFee: 11000, recorded: 9900 });
    const q = await quote({ userId: "u", designation: { name: "Member", fee: 0 }, plan: sadasya });
    assert.equal(q.due, 0);
  });

  it("paying more than owed leaves nothing due and the rest as credit, never a negative amount", async () => {
    state.joining = 3000;
    const q = await quote({ userId: "u", designation: { name: "Member", fee: 1000 }, plan: null });
    assert.equal(q.due, 0);
    assert.equal(q.credit, 1000);
  });

  it("a volunteer is exempt from an exempt category's fee, but not from others", async () => {
    state.volunteer = true;
    assert.equal((await quote({ userId: "u", designation: { name: "Member", fee: 0 }, plan: { slug: "sadasya", name: "Sadasya", fee: 500 } })).due, 0);
    assert.equal((await quote({ userId: "u", designation: { name: "Member", fee: 0 }, plan: karyakarta })).due, 11000);
  });

  it("a visitor (not signed in) sees the full price", async () => {
    const q = await quote({ userId: null, designation: president, plan: karyakarta });
    assert.equal(q.due, 16100);
  });
});

describe("allocating payments to what they paid for", () => {
  it("₹1,100 joining + ₹4,000 both go to the ₹5,100 President fee", () => {
    const rows = allocate([{ source: "joining", id: "j1", amount: 1100 }, { source: "team", id: "t1", amount: 4000 }], [{ charge: "designation", appointmentId: "a1", label: "President, Rajasthan", amount: 5100 }]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.charge === "designation"));
    assert.equal(rows.reduce((s, r) => s + r.amount, 0), 5100);
  });

  it("a joining fee with nothing to pay for yet is credit", () => {
    const rows = allocate([{ source: "joining", id: "j1", amount: 1100 }], []);
    assert.deepEqual(rows.map((r) => [r.charge, r.amount]), [["credit", 1100]]);
  });

  it("one payment is split over two charges, membership first", () => {
    const rows = allocate([{ source: "team", id: "t1", amount: 12000 }], [
      { charge: "membership", label: "Membership: Karyakarta", amount: 11000 },
      { charge: "designation", appointmentId: "a", label: "Secretary", amount: 2100 },
    ]);
    assert.equal(rows.find((r) => r.charge === "membership").amount, 11000);
    assert.equal(rows.find((r) => r.charge === "designation").amount, 1000);
  });

  it("the oldest payment is used first; what is left becomes credit", () => {
    const rows = allocate([{ source: "team", id: "t1", amount: 500 }, { source: "team", id: "t2", amount: 500 }], [{ charge: "designation", appointmentId: "a", label: "x", amount: 800 }]);
    assert.equal(rows.map((r) => `${r.paymentId}:${r.charge}:${r.amount}`).join(), "t1:designation:500,t2:designation:300,t2:credit:200");
  });
});

describe("the price of a designation change", () => {
  const change = (extra = {}) => ({ userId: "u", appointmentId: "a", toDesignationId: "pres", toPlanId: null, appointmentPlanId: null, newFee: 5100, waived: 0, ...extra });
  beforeEach(() => {
    state.joining = 1100;
    state.designations = { pres: { id: "pres", name: "President", fee: 5100 }, mem: { id: "mem", name: "Member", fee: 0 } };
  });

  it("the brief's example: ₹1,100 paid, President ₹5,100 → ₹4,000", async () => {
    assert.equal((await changeQuote(change())).due, 4000);
  });

  it("having also paid the ₹1,100 Secretary fee → ₹2,900", async () => {
    state.recorded = 1100;
    assert.equal((await changeQuote(change())).due, 2900);
  });

  it("a waiver comes off and is shown in the breakdown", async () => {
    state.recorded = 1100;
    const q = await changeQuote(change({ waived: 900 }));
    assert.equal(q.due, 2000);
    assert.ok(q.lines.some((l) => l.key === "waived"));
  });

  it("a downgrade owes nothing and keeps the difference as credit (no automatic refund)", async () => {
    state.recorded = 1100;
    const q = await changeQuote(change({ toDesignationId: "mem", newFee: 0 }));
    assert.equal(q.due, 0);
    assert.equal(q.spare, 2200);
  });
});
