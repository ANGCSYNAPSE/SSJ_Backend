// Referral points: the rewards spec's cases worked through the rules, and the admin's checks on rules.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { pointsAt, rulesFrom, DEFAULT_RULES } = await import("../../src/services/referrals.service.js");
const v = await import("../../src/validators/referrals.validator.js");

/**
 * A small network walked the way the server credits it: every new person gets the welcome points, plus the bonus when they
 * joined with a code; then everyone above them in their own line, the main account at the top included, earns the points of
 * their level. Other branches earn nothing. Someone who joined without a code sits directly under the main account.
 */
function network(rules = DEFAULT_RULES) {
  const r = rulesFrom(rules);
  const referrer = new Map();
  const ledger = [];
  let master = null;
  const above = (who) => (who === master ? null : (referrer.get(who) ?? master));
  return {
    root(who) {
      referrer.set(who, null);
      master = who;
    },
    join(who, by) {
      referrer.set(who, by);
      ledger.push([who, r.welcomePoints]);
      if (by) ledger.push([who, r.referralBonusPoints]);
      for (let up = above(who), level = 1; up; up = above(up), level += 1) {
        const p = pointsAt(r, level);
        if (p > 0) ledger.push([up, p]);
      }
    },
    balance: (who) => ledger.filter(([w]) => w === who).reduce((s, [, p]) => s + p, 0),
  };
}

describe("referral points", () => {
  it("joining with someone's code: the new person 50 (25 welcome + 25 bonus), the referrer 100", () => {
    const n = network();
    n.root("Master");
    n.join("A", null);
    n.join("Gitesh", "A");
    assert.equal(n.balance("Gitesh"), 50);
    assert.equal(n.balance("A"), 25 + 100); // A's own welcome + 100 for Gitesh
    assert.equal(n.balance("Master"), 100); // A joined without a code, so A is directly under it
  });

  it("coming straight to the website (no code): the welcome 25, and the main account earns as their direct referrer", () => {
    const n = network();
    n.root("Master");
    n.join("Solo", null);
    assert.equal(n.balance("Solo"), 25);
    assert.equal(n.balance("Master"), 100);
  });

  it("joining with the main account's code pays it like anyone's code", () => {
    const n = network();
    n.root("Master");
    n.join("U", "Master");
    assert.equal(n.balance("U"), 50);
    assert.equal(n.balance("Master"), 100);
  });

  it("with only the owner's points set, nobody above the owner earns", () => {
    const n = network();
    n.root("Master");
    n.join("A", "Master");
    n.join("B", "A");
    n.join("C", "B");
    n.join("D", "C");
    assert.equal(n.balance("A"), 50 + 100); // B only
    assert.equal(n.balance("B"), 50 + 100);
    assert.equal(n.balance("Master"), 100); // A only
  });

  it("points per level, then a figure for everyone further up: nobody in the chain is left out, however long", () => {
    const rules = { levelPoints: [100, 20, 10, 5], deeperPoints: 1 };
    const r = rulesFrom(rules);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 500].map((l) => pointsAt(r, l)), [100, 20, 10, 5, 1, 1, 1]);
    const n = network(rules);
    n.root("Master");
    let last = "Master";
    for (let i = 1; i <= 30; i += 1) {
      n.join(`P${i}`, last);
      last = `P${i}`;
    }
    // P30 joined under P29: P29 100, P28 20, P27 10, P26 5, then 1 for each of the 25 people above, the main account included
    assert.equal(n.balance("P29"), 50 + 100 /* P30 */);
    assert.equal(n.balance("Master"), 100 + 20 + 10 + 5 + 26 * 1 /* P1 (100), P2 (20), P3 (10), P4 (5), then P5..P30 at 1 */);
    // the top person under the main account earns from every join below: the person at the far end of the chain too
    assert.ok(n.balance("P1") > 100 + 20 + 10 + 5 + 20);
  });

  it("only the people above in your own branch are paid: another branch earns nothing", () => {
    const n = network({ levelPoints: [100, 20, 10], deeperPoints: 1 });
    n.root("Master");
    n.join("A", "Master");
    n.join("B", "Master");
    n.join("A1", "A");
    n.join("A2", "A1");
    // A2's join pays A1 100, A 20 and the main account 10; B (a different branch) gets nothing from it
    assert.equal(n.balance("B"), 50);
    assert.equal(n.balance("A1"), 50 + 100);
    assert.equal(n.balance("A"), 50 + 100 + 20); // A1 (direct), A2 (level 2)
    assert.equal(n.balance("Master"), 100 + 100 + 20 + 10); // A, B (direct), A1 (level 2), A2 (level 3)
  });

  it("a chain that starts with someone who joined without a code still reaches the main account", () => {
    const n = network({ levelPoints: [100, 20, 10], deeperPoints: 1 });
    n.root("Master");
    n.join("Solo", null); // directly under the main account
    n.join("X", "Solo");
    assert.equal(n.balance("Solo"), 25 + 100);
    assert.equal(n.balance("Master"), 100 + 20); // Solo (level 1), X (level 2)
  });

  it("rules saved as percentages of the direct reward become whole points", () => {
    const r = rulesFrom({ levelPoints: [100], uplinePercents: [20, 10], deeperPercent: 2 });
    assert.deepEqual(r.levelPoints, [100, 20, 10]);
    assert.equal(r.deeperPoints, 2);
  });

  it("points are always whole numbers, never negative", () => {
    const r = rulesFrom({ levelPoints: [100, 20.7, -5], deeperPoints: 1.9 });
    assert.deepEqual(r.levelPoints, [100, 20, 0]);
    assert.equal(r.deeperPoints, 1);
  });

  it("nothing stored: the defaults", () => {
    const rules = rulesFrom({});
    assert.deepEqual([rules.welcomePoints, rules.referralBonusPoints, rules.levelPoints, rules.deeperPoints, rules.joinerPoints], [25, 25, [100], 0, 50]);
  });
});

describe("the admin's checks", () => {
  it("accepts the starting rules", () => {
    const start = { welcomePoints: 50, referralBonusPoints: 50, levelPoints: [50], deeperPoints: 0, milestoneBasis: "network" };
    assert.ok(v.referralRulesSchema.safeParse(start).success);
    // an older admin panel's extra fields are dropped, not refused
    const old = v.referralRulesSchema.safeParse({ ...start, joinerPoints: 100, rootPoints: 10, masterPercent: 10 });
    assert.ok(old.success);
    assert.equal("joinerPoints" in old.data, false);
    assert.equal("masterPercent" in old.data, false, "the main account's old flat reward is dropped");
    assert.ok(v.referralRulesSchema.safeParse({ ...start, levelPoints: [100, 20, 10, 5], deeperPoints: 1 }).success);
    // each level the same or less than the one below it
    assert.equal(v.referralRulesSchema.safeParse({ ...start, levelPoints: [100, 20, 30] }).success, false);
    assert.equal(v.referralRulesSchema.safeParse({ ...start, levelPoints: [100, 20], deeperPoints: 25 }).success, false);
    assert.equal(v.referralRulesSchema.safeParse({ ...start, levelPoints: [50, 60] }).success, false);
    // whole points only
    assert.equal(v.referralRulesSchema.safeParse({ ...start, levelPoints: [100, 2.5] }).success, false);
    assert.equal(v.referralRulesSchema.safeParse({ ...start, levelPoints: [100, -1] }).success, false);
    // an older admin panel's percentages are accepted and ignored
    assert.ok(v.referralRulesSchema.safeParse({ ...start, uplinePercents: [10, 5], deeperPercent: 2 }).success);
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
