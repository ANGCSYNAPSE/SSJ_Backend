// Referral points (Phase 3): the brief's examples worked through the level rules, and the admin's checks on rules.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { pointsAt, DEFAULT_RULES } = await import("../../src/services/referrals.service.js");
const v = await import("../../src/validators/referrals.validator.js");

/** A small network: who referred whom, and every credit, walked up the chain as the database does. */
function network() {
  const referrer = new Map();
  const ledger = [];
  return {
    root: (who) => referrer.set(who, null),
    join(who, by, rules = DEFAULT_RULES) {
      referrer.set(who, by);
      ledger.push([who, rules.joinerPoints]);
      for (let up = by, level = 1; up; up = referrer.get(up), level += 1) {
        const p = pointsAt(rules, level);
        if (p > 0) ledger.push([up, p]);
      }
    },
    balance: (who) => ledger.filter(([w]) => w === who).reduce((s, [, p]) => s + p, 0),
  };
}

describe("referral points by level", () => {
  it("example 1: A refers Gitesh → Gitesh 100, A 50", () => {
    const n = network();
    n.root("A");
    n.join("Gitesh", "A");
    assert.equal(n.balance("Gitesh"), 100);
    assert.equal(n.balance("A"), 50);
  });

  it("example 2: Gitesh refers four → Gitesh 300, A 90, each new person 100", () => {
    const n = network();
    n.root("A");
    n.join("Gitesh", "A");
    for (const u of ["U1", "U2", "U3", "U4"]) n.join(u, "Gitesh");
    assert.equal(n.balance("Gitesh"), 300);
    assert.equal(n.balance("A"), 90);
    for (const u of ["U1", "U2", "U3", "U4"]) assert.equal(n.balance(u), 100);
  });

  it("level 3 pays nothing until the admin sets it", () => {
    const n = network();
    n.root("A");
    n.join("Gitesh", "A");
    n.join("U1", "Gitesh");
    n.join("V1", "U1");
    assert.equal(n.balance("A"), 60);
    assert.equal(n.balance("Gitesh"), 160); // 100 joining + 50 for U1 + 10 for V1
    assert.equal(n.balance("U1"), 150);
  });

  it("custom rules: 50, 10, 5, then 1 for every deeper level", () => {
    const rules = { ...DEFAULT_RULES, levelPoints: [50, 10, 5], deeperPoints: 1 };
    assert.deepEqual([1, 2, 3, 4, 9].map((l) => pointsAt(rules, l)), [50, 10, 5, 1, 1]);
  });
});

describe("the admin's checks", () => {
  it("accepts the starting rules", () => {
    assert.ok(v.referralRulesSchema.safeParse({ joinerPoints: 100, levelPoints: [50, 10], deeperPoints: 0, milestoneBasis: "network" }).success);
  });
  it("refuses a 0-point adjustment, or one without a reason", () => {
    assert.equal(v.adjustPointsSchema.safeParse({ points: 0, reason: "because" }).success, false);
    assert.equal(v.adjustPointsSchema.safeParse({ points: 10, reason: "x" }).success, false);
  });
  it("refuses two milestones at the same level", () => {
    const m = (level, name, target) => ({ level, name, target, points: 0, isActive: true });
    assert.equal(v.milestonesSchema.safeParse({ milestones: [m(1, "a", 1), m(1, "b", 5)] }).success, false);
  });
});
