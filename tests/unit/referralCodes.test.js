// Choosing one's own referral code, and the breakdown of where points came from.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { resetDb } from "./support/fakeDatabase.mjs";

const { checkCode, changeCode, breakdownOf, offerOf, trailingNumber, masterShareOf, readRules } = await import("../../src/services/referrals.service.js");

const ME = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

/** codes: today's code per person, and old codes per person. */
let current;
let old;
let second;
/** the referral rules as saved (null = never saved) */
let saved;
beforeEach(() => {
  current = { [ME]: "SJABC234", [OTHER]: "RAMESH01" };
  old = { OLDMINE1: ME, OLDHIS01: OTHER };
  second = {};
  saved = null;
  resetDb((q, params) => {
    if (q.startsWith("SELECT value FROM app_settings")) return saved ? [{ value: saved }] : [];
    if (q.startsWith("SELECT referral_code, referral_code_2 FROM users WHERE id")) return [{ referral_code: current[params[0]], referral_code_2: second[params[0]] ?? null }];
    if (q.startsWith("SELECT id FROM users WHERE referral_code = $1 UNION ALL")) {
      const code = params[0];
      const today = Object.entries(current).find(([, c]) => c === code)?.[0] ?? Object.entries(second).find(([, c]) => c === code)?.[0];
      return today ? [{ id: today }] : old[code] ? [{ id: old[code] }] : [];
    }
    if (q.startsWith("INSERT INTO referral_code_aliases")) return (old[params[0]] = params[1]), [];
    if (q.startsWith("DELETE FROM referral_code_aliases")) return (delete old[params[0]]), [];
    if (q.startsWith("UPDATE users SET referral_code_2")) return (second[params[1]] = params[0]), [];
    if (q.startsWith("UPDATE users SET referral_code")) return (current[params[1]] = params[0]), [];
    if (q.startsWith("INSERT INTO audit_logs")) return [];
    throw new Error(`unexpected query: ${q.slice(0, 90)}`);
  });
});

describe("choosing a referral code", () => {
  it("accepts a free code, written any way, and keeps the old one working for the same person", async () => {
    const result = await changeCode(ME, " shyam-bhakt ji ");
    assert.equal(result.code, "SHYAMBHAKTJI");
    assert.equal(current[ME], "SHYAMBHAKTJI");
    assert.equal(old.SJABC234, ME, "the old code still belongs to them");
  });

  it("refuses someone else's code, today's or old", async () => {
    assert.equal((await checkCode(ME, "RAMESH01")).available, false);
    assert.equal((await checkCode(ME, "OLDHIS01")).available, false);
    await assert.rejects(changeCode(ME, "ramesh01"), /already has this code/);
  });

  it("lets a person take back one of their own old codes", async () => {
    assert.equal((await checkCode(ME, "OLDMINE1")).available, true);
    await changeCode(ME, "OLDMINE1");
    assert.equal(current[ME], "OLDMINE1");
    assert.equal(old.OLDMINE1, undefined);
  });

  it("refuses bad shapes and reserved words", async () => {
    for (const bad of ["AB1", "ABCDEFGHIJKLMNOPQRSTU", "SHYAM@123", "ADMIN", "shyamjagat"]) {
      assert.equal((await checkCode(ME, bad)).available, false, bad);
    }
    assert.equal((await checkCode(ME, "SJABC234")).message, "This is already one of your codes.");
  });

  it("takes any name or a mobile number, long or ending in a number, with no offer attached", async () => {
    for (const ok of ["9876543210", "ROHITKUMARSHARMA", "ROHIT300", "SH200", "ABCD"]) {
      const check = await checkCode(ME, ok);
      assert.equal(check.available, true, ok);
      assert.equal(check.offer, null, ok);
    }
  });

  it("has no limit on how often a code is changed", async () => {
    for (const code of ["NEWCODEA", "NEWCODEB", "NEWCODEC", "NEWCODED"]) await changeCode(ME, code);
    assert.equal(current[ME], "NEWCODED");
  });

  it("keeps a second code beside the first, and both are theirs", async () => {
    const result = await changeCode(ME, "9876543210", { slot: 2 });
    assert.equal(result.slot, 2);
    assert.equal(second[ME], "9876543210");
    assert.equal(current[ME], "SJABC234", "the main code is untouched");
    assert.equal((await checkCode(ME, "9876543210")).message, "This is already one of your codes.");
    assert.equal((await checkCode(OTHER, "9876543210")).available, false, "nobody else can take it");
    await changeCode(ME, "ROHITSHARMA", { slot: 2 });
    assert.equal(old["9876543210"], ME, "the second code it replaced keeps working for them");
  });
});

describe("offer codes (paused until phase two)", () => {
  it("reads the number at the end only after letters, and never with a leading zero", () => {
    assert.equal(trailingNumber("ROHIT300"), 300);
    assert.equal(trailingNumber("SH100"), 100);
    assert.equal(trailingNumber("SJP75S8R"), null);
    assert.equal(trailingNumber("ROHIT0300"), null);
    assert.equal(trailingNumber("R300"), null, "needs two letters");
  });

  it("no code carries an offer while offers are paused", () => {
    const rules = { codeOffers: [100, 300], masterPercent: 10 };
    assert.equal(offerOf("ROHIT300", rules), null);
    assert.equal(masterShareOf({ masterPercent: 10 }, 200), 20, "10% of 200");
  });

  it("starts with 100 and 300, and keeps what the admin saved (cleaned, at most 3)", async () => {
    assert.deepEqual((await readRules()).codeOffers, [100, 300]);
    saved = { codeOffers: [500, 200, 200, -5, 1000, 2000] };
    assert.deepEqual((await readRules()).codeOffers, [200, 500, 1000]);
  });
});

describe("where points came from", () => {
  it("adds the parts up to the total, and an empty account is all zero", () => {
    const b = breakdownOf({ welcome_points: 100, welcome_count: 1, direct_points: 150, direct_count: 3, chain_points: 20, chain_count: 2, main_points: 0, main_count: 0, milestone_points: 25, milestone_count: 1, seva_points: 30, seva_count: 2, adjustment_points: -5, adjustment_count: 1 });
    assert.equal(b.total, 320);
    assert.deepEqual(b.parts.direct, { points: 150, count: 3 });
    assert.equal(breakdownOf(null).total, 0);
  });
});
