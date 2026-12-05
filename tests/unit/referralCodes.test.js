// Choosing one's own referral code, and the breakdown of where points came from.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db, resetDb } from "./support/fakeDatabase.mjs";

const { checkCode, changeCode, breakdownOf, offerOf, trailingNumber, masterShareOf, readRules } = await import("../../src/services/referrals.service.js");

const ME = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

/** codes: today's code per person, and old codes per person. */
let current;
let old;
let changesThisMonth;
/** the referral rules as saved (null = never saved) */
let saved;
beforeEach(() => {
  current = { [ME]: "SJABC234", [OTHER]: "RAMESH01" };
  old = { OLDMINE1: ME, OLDHIS01: OTHER };
  changesThisMonth = 0;
  saved = null;
  resetDb((q, params) => {
    if (q.startsWith("SELECT value FROM app_settings")) return saved ? [{ value: saved }] : [];
    if (q.startsWith("SELECT referral_code FROM users WHERE id")) return [{ referral_code: current[params[0]] }];
    if (q.startsWith("SELECT id FROM users WHERE referral_code = $1 UNION ALL")) {
      const code = params[0];
      const today = Object.entries(current).find(([, c]) => c === code)?.[0];
      return today ? [{ id: today }] : old[code] ? [{ id: old[code] }] : [];
    }
    if (q.startsWith("SELECT COUNT(*)::int AS n FROM referral_code_aliases")) return [{ n: changesThisMonth }];
    if (q.startsWith("INSERT INTO referral_code_aliases")) return (old[params[0]] = params[1]), [];
    if (q.startsWith("DELETE FROM referral_code_aliases")) return (delete old[params[0]]), [];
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
    for (const bad of ["AB1C", "ABCDEFGHIJKLM", "SHYAM@123", "12345678", "ADMIN", "shyamjagat"]) {
      assert.equal((await checkCode(ME, bad)).available, false, bad);
    }
    assert.equal((await checkCode(ME, "SJABC234")).message, "This is already your code.");
  });

  it("a person may change it 3 times in 30 days; the admin is not limited", async () => {
    changesThisMonth = 3;
    await assert.rejects(changeCode(ME, "NEWCODEX"), /3 times in 30 days/);
    const byAdmin = await changeCode(ME, "NEWCODEX", { adminId: OTHER });
    assert.equal(byAdmin.code, "NEWCODEX");
    assert.equal(db.log.some((l) => l.text.startsWith("SELECT COUNT(*)::int AS n FROM referral_code_aliases") && l === db.log.at(-1)), false);
  });
});

describe("offer codes (ROHIT300 gives 300 points to whoever joins)", () => {
  it("reads the number at the end only after letters, and never with a leading zero", () => {
    assert.equal(trailingNumber("ROHIT300"), 300);
    assert.equal(trailingNumber("SH100"), 100);
    assert.equal(trailingNumber("SJP75S8R"), null);
    assert.equal(trailingNumber("ROHIT0300"), null);
    assert.equal(trailingNumber("R300"), null, "needs two letters");
  });

  it("a code carries an offer only while the admin runs that number", () => {
    const rules = { codeOffers: [100, 300], masterPercent: 10 };
    assert.equal(offerOf("ROHIT300", rules), 300);
    assert.equal(offerOf("ROHIT200", rules), null);
    assert.equal(offerOf("ROHIT300", { ...rules, codeOffers: [200] }), null);
    assert.equal(masterShareOf({ masterPercent: 10 }, 200), 20, "10% of 200");
  });

  it("starts with 100 and 300, and keeps what the admin saved (cleaned, at most 3)", async () => {
    assert.deepEqual((await readRules()).codeOffers, [100, 300]);
    saved = { codeOffers: [500, 200, 200, -5, 1000, 2000] };
    assert.deepEqual((await readRules()).codeOffers, [200, 500, 1000]);
  });

  it("lets a member end their code in an offer number, and in no other number", async () => {
    saved = { codeOffers: [200] };
    const ok = await checkCode(ME, "shubham200");
    assert.equal(ok.available, true);
    assert.equal(ok.offer, 200);
    assert.match(ok.message, /gets 200 points/);
    assert.equal((await checkCode(ME, "SH200")).available, true, "5 letters and numbers is enough");
    const bad = await checkCode(ME, "SHUBHAM300");
    assert.equal(bad.available, false);
    assert.match(bad.message, /only when it is an offer: 200 \(for example SHUBHAM200\)/);
    assert.equal((await checkCode(ME, "SHUBHAMJI")).offer, null, "a plain code is fine and carries no offer");
  });

  it("lets a person take back their own old code even if its number is no longer an offer", async () => {
    old.ROHIT300 = ME;
    saved = { codeOffers: [100] };
    assert.equal((await checkCode(ME, "ROHIT300")).available, true);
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
