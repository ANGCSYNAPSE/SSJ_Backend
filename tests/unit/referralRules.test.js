// Referral points: the rewards spec's cases worked through the rules, and the admin's checks on rules.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { pointsAt, masterPointsOf, DEFAULT_RULES } = await import("../../src/services/referrals.service.js");
const v = await import("../../src/validators/referrals.validator.js");

/**
 * A small network walked the way the server credits it: every new person gets the welcome points, plus the bonus when they
 * joined with a code; each upline level gets its points (the main account never takes referral points); the main account
 * gets its platform reward (masterPercent of the direct reward) for every registration, at any depth.
 */
function network(rules = DEFAULT_RULES) {
  const referrer = new Map();
  const ledger = [];
  let master = null;
  return {
    root(who) {
      referrer.set(who, null);
      master = who;
    },
    join(who, by) {
      referrer.set(who, by);
      ledger.push([who, rules.welcomePoints]);
      if (by) ledger.push([who, rules.referralBonusPoints]);
      for (let up = by, level = 1; up; up = referrer.get(up), level += 1) {
        const p = pointsAt(rules, level);
        if (p > 0 && up !== master) ledger.push([up, p]);
      }
      if (master) ledger.push([master, masterPointsOf(rules)]);
    },
    balance: (who) => ledger.filter(([w]) => w === who).reduce((s, [, p]) => s + p, 0),
  };
}

describe("referral points", () => {
  it("joining with someone's code: the new person 100 (50 welcome + 50 bonus), the referrer 50, the main account 5", () => {
    const n = network();
    n.root("Master");
    n.join("A", null);
    n.join("Gitesh", "A");
    assert.equal(n.balance("Gitesh"), 100);
    assert.equal(n.balance("A"), 50 + 50); // A's own welcome + 50 for Gitesh
    assert.equal(n.balance("Master"), 10); // 5 for A, 5 for Gitesh
  });

  it("joining without a code: the welcome 50 only (and the main account still gets 5)", () => {
    const n = network();
    n.root("Master");
    n.join("Solo", null);
    assert.equal(n.balance("Solo"), 50);
    assert.equal(n.balance("Master"), 5);
  });

  it("case 1: joining with the Shyam Jagat (main account) code: the new person 100, the main account 5 and no more", () => {
    const n = network();
    n.root("Master");
    n.join("U", "Master");
    assert.equal(n.balance("U"), 100);
    assert.equal(n.balance("Master"), 5);
  });

  it("only the direct referrer is paid; the main account is paid for every registration at any depth", () => {
    const n = network();
    n.root("Master");
    n.join("A", "Master");
    n.join("B", "A");
    n.join("C", "B");
    n.join("D", "C");
    assert.equal(n.balance("A"), 100 + 50); // B only, nothing for C or D
    assert.equal(n.balance("B"), 100 + 50);
    assert.equal(n.balance("Master"), 4 * 5);
  });

  it("the main account's share follows its percentage of the direct reward", () => {
    assert.equal(masterPointsOf(DEFAULT_RULES), 5);
    assert.equal(masterPointsOf({ ...DEFAULT_RULES, masterPercent: 20 }), 10);
    assert.equal(masterPointsOf({ ...DEFAULT_RULES, masterPercent: 0 }), 0);
    assert.equal(masterPointsOf({ ...DEFAULT_RULES, levelPoints: [30], masterPercent: 10 }), 3);
  });

  it("custom rules: 50, 10, 5, then 1 for every deeper level", () => {
    const rules = { ...DEFAULT_RULES, levelPoints: [50, 10, 5], deeperPoints: 1 };
    assert.deepEqual([1, 2, 3, 4, 9].map((l) => pointsAt(rules, l)), [50, 10, 5, 1, 1]);
  });
});

describe("the admin's checks", () => {
  it("accepts the starting rules", () => {
    const start = { welcomePoints: 50, referralBonusPoints: 50, levelPoints: [50], deeperPoints: 0, milestoneBasis: "network", masterPercent: 10 };
    assert.ok(v.referralRulesSchema.safeParse(start).success);
    // an older admin panel's extra fields are dropped, not refused
    const old = v.referralRulesSchema.safeParse({ ...start, joinerPoints: 100, rootPoints: 10 });
    assert.ok(old.success);
    assert.equal("joinerPoints" in old.data, false);
    assert.equal(v.referralRulesSchema.safeParse({ ...start, masterPercent: 101 }).success, false);
  });
  it("a promotion always adds points", () => {
    assert.ok(v.adjustPointsSchema.safeParse({ points: 25, reason: "Diwali campaign", kind: "promotion" }).success);
    assert.equal(v.adjustPointsSchema.safeParse({ points: -25, reason: "Diwali campaign", kind: "promotion" }).success, false);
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
