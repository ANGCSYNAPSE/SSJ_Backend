// The referral ranks: Bronze 3 … Arc 1, worked out from the steps a person has reached.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { rankLadder, RANK_TIERS } = await import("../../src/services/referrals.service.js");

/** The standard ladder, as the migration seeds it. */
const seeded = [...readFileSync(new URL("../../src/db/migrations/074_referral_ranks.sql", import.meta.url), "utf8").matchAll(/\((\d+), '([^']+)', '(\w+)', (\d), (\d+)\)/g)].map(
  ([, level, name, tier, division, target]) => ({ level: +level, name, tier, division: +division, target: +target, points: 0 }),
);
const reachedAt = (size, seen = true) => seeded.map((s) => ({ ...s, achievedAt: s.target <= size ? "2026-12-01" : null, seenAt: s.target <= size && seen ? "2026-12-01" : null }));

describe("the standard ranks", () => {
  it("has seven metals of three steps, 3 before 2 before 1, with rising targets", () => {
    assert.equal(seeded.length, 21);
    assert.deepEqual([...new Set(seeded.map((s) => s.tier))], RANK_TIERS);
    seeded.forEach((s, i) => {
      assert.equal(s.division, 3 - (i % 3));
      if (i) assert.ok(s.target > seeded[i - 1].target);
    });
  });

  it("follows the agreed numbers: Bronze 3 at 1, Bronze 1 from 6, Silver 3 from 11, Silver 2 from 26", () => {
    const at = (size) => rankLadder(reachedAt(size), size).rank?.name ?? null;
    assert.equal(at(0), null);
    assert.equal(at(1), "Bronze 3");
    assert.equal(at(5), "Bronze 2");
    assert.equal(at(6), "Bronze 1");
    assert.equal(at(10), "Bronze 1");
    assert.equal(at(11), "Silver 3");
    assert.equal(at(25), "Silver 3");
    assert.equal(at(26), "Silver 2");
    assert.equal(at(50), "Silver 2");
    assert.equal(at(51), "Silver 1");
    assert.equal(at(101), "Gold 3");
  });
});

describe("rankLadder", () => {
  it("says how many more people the next rank needs", () => {
    const { next } = rankLadder(reachedAt(8), 8);
    assert.equal(next.name, "Silver 3");
    assert.equal(next.needed, 3);
  });

  it("reports the highest unseen step once, with every unseen step's points", () => {
    const steps = reachedAt(12).map((s) => ({ ...s, seenAt: s.target <= 1 ? "x" : null, points: s.achievedAt ? 10 : 0 }));
    const { news } = rankLadder(steps, 12);
    assert.equal(news.name, "Silver 3");
    assert.equal(news.tier, "silver");
    assert.equal(news.steps, 3);
    assert.equal(news.points, 30);
    assert.equal(rankLadder(reachedAt(12), 12).news, null);
  });

  it("keeps a rank once reached, and skips a switched-off step as the next one", () => {
    const steps = reachedAt(6).map((s) => (s.name === "Silver 3" ? { ...s, isActive: false } : s));
    const { rank, next } = rankLadder(steps, 3);
    assert.equal(rank.name, "Bronze 1");
    assert.equal(next.name, "Silver 2");
  });
});
