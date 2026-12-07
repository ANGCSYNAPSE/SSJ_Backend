// Referral points: the rewards spec's cases worked through the rules, and the admin's checks on rules.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { pointsAt, masterPointsOf, rulesFrom, DEFAULT_RULES } = await import("../../src/services/referrals.service.js");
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
  it("joining with someone's code: the new person 50 (25 welcome + 25 bonus), the referrer 100, the main account 10", () => {
    const n = network();
    n.root("Master");
    n.join("A", null);
    n.join("Gitesh", "A");
    assert.equal(n.balance("Gitesh"), 50);
    assert.equal(n.balance("A"), 25 + 100); // A's own welcome + 100 for Gitesh
    assert.equal(n.balance("Master"), 20); // 10 for A, 10 for Gitesh
  });

  it("coming straight to the website (no code): the welcome 25 only (and the main account still gets 10)", () => {
    const n = network();
    n.root("Master");
    n.join("Solo", null);
    assert.equal(n.balance("Solo"), 25);
    assert.equal(n.balance("Master"), 10);
  });

  it("case 1: joining with the Shyam Jagat (main account) code: the new person 50, the main account 10 and no more", () => {
    const n = network();
    n.root("Master");
    n.join("U", "Master");
    assert.equal(n.balance("U"), 50);
    assert.equal(n.balance("Master"), 10);
  });

  it("by default only the direct referrer is paid; the main account is paid for every registration at any depth", () => {
    const n = network();
    n.root("Master");
    n.join("A", "Master");
    n.join("B", "A");
    n.join("C", "B");
    n.join("D", "C");
    assert.equal(n.balance("A"), 50 + 100); // B only, nothing for C or D
    assert.equal(n.balance("B"), 50 + 100);
    assert.equal(n.balance("Master"), 4 * 10);
  });

  it("with upline percentages the reward climbs the chain to the top: 10% at level 2, 5% at level 3, 2% above", () => {
    const rules = rulesFrom({ levelPoints: [100], uplinePercents: [10, 5], deeperPercent: 2 });
    assert.deepEqual(rules.levelPoints, [100, 10, 5]);
    assert.equal(rules.deeperPoints, 2);
    const n = network(rules);
    n.root("Master");
    n.join("A", "Master");
    n.join("B", "A");
    n.join("C", "B");
    n.join("D", "C");
    n.join("E", "D");
    // A is above B (direct), C (level 2), D (level 3) and E (level 4)
    assert.equal(n.balance("A"), 50 + 100 + 10 + 5 + 2);
    assert.equal(n.balance("D"), 50 + 100);
  });

  it("the main account's share follows its percentage of the direct reward", () => {
    assert.equal(masterPointsOf(DEFAULT_RULES), 10);
    assert.equal(masterPointsOf({ ...DEFAULT_RULES, masterPercent: 20 }), 20);
    assert.equal(masterPointsOf({ ...DEFAULT_RULES, masterPercent: 0 }), 0);
    assert.equal(masterPointsOf({ ...DEFAULT_RULES, levelPoints: [30], masterPercent: 10 }), 3);
  });

  it("rules saved as points per level become the same percentages", () => {
    const rules = rulesFrom({ levelPoints: [50, 10, 5], deeperPoints: 1 });
    assert.deepEqual(rules.uplinePercents, [20, 10]);
    assert.equal(rules.deeperPercent, 2);
    assert.deepEqual([1, 2, 3, 4, 9].map((l) => pointsAt(rules, l)), [50, 10, 5, 1, 1]);
  });

  it("nothing stored: the defaults", () => {
    const rules = rulesFrom({});
    assert.deepEqual([rules.welcomePoints, rules.referralBonusPoints, rules.levelPoints[0], rules.joinerPoints], [25, 25, 100, 50]);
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
    assert.ok(v.referralRulesSchema.safeParse({ ...start, uplinePercents: [10, 5], deeperPercent: 2 }).success);
    assert.equal(v.referralRulesSchema.safeParse({ ...start, uplinePercents: [120] }).success, false);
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
