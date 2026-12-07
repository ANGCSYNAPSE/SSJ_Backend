// The points wallet: the discount on a payment, worked out on the server from the price, the balance and the admin's limits.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { planRedemption, DEFAULT_CONFIG, TYPE_OF } = await import("../../src/services/wallet.service.js");
const v = await import("../../src/validators/wallet.validator.js");

// worked at 10 points a rupee, so the rounding is tested too; the default is 1 point = ₹1
const config = { ...DEFAULT_CONFIG, pointsPerRupee: 10, services: { seva: { enabled: true, maxPercent: 100 }, registration: { enabled: true, maxPercent: 100 } } };
const plan = (price, available, wanted = null, cfg = config, service = "seva") => planRedemption({ price, available, wanted, config: cfg, service });

describe("points discount (10 points = ₹1)", () => {
  it("by default 1 point is ₹1: ₹1100 with 200 points → ₹200 off", () => {
    assert.equal(DEFAULT_CONFIG.pointsPerRupee, 1);
    const p = plan(1100, 200, null, { ...config, pointsPerRupee: DEFAULT_CONFIG.pointsPerRupee });
    assert.deepEqual([p.points, p.discount, p.payable], [200, 200, 900]);
  });
  it("₹1100 with 200 points → ₹20 off, ₹1080 to pay", () => {
    const p = plan(1100, 200);
    assert.equal(p.points, 200);
    assert.equal(p.discount, 20);
    assert.equal(p.payable, 1080);
  });
  it("registration ₹500 with 1000 points → ₹100 off, ₹400 to pay", () => {
    const p = plan(500, 1000, null, config, "registration");
    assert.deepEqual([p.points, p.discount, p.payable], [1000, 100, 400]);
  });
  it("₹1100 with 50 points → ₹5 off, ₹1095", () => {
    assert.equal(plan(1100, 50).payable, 1095);
  });
  it("using points is optional: 0 points is the full price", () => {
    const p = plan(1100, 500, 0);
    assert.deepEqual([p.points, p.discount, p.payable], [0, 0, 1100]);
  });
  it("only whole rupees: 205 points use 200 for ₹20", () => {
    const p = plan(1100, 205, 205);
    assert.deepEqual([p.points, p.discount], [200, 20]);
  });
  it("never more than the person has, however many they ask for", () => {
    const p = plan(1100, 120, 5000);
    assert.deepEqual([p.points, p.discount, p.payable], [120, 12, 1088]);
  });
  it("never a zero or negative amount to pay: at least ₹1 is left", () => {
    const p = plan(100, 100_000);
    assert.equal(p.payable, 1);
    assert.equal(p.discount, 99);
  });
  it("below the minimum: not allowed", () => {
    const p = plan(1100, 5);
    assert.equal(p.allowed, false);
    assert.equal(p.points, 0);
    assert.equal(p.payable, 1100);
  });
  it("asking for fewer than the minimum is an error, not a silent change", () => {
    const p = plan(1100, 500, 5, { ...config, minPoints: 10 });
    assert.equal(p.error, true);
  });
  it("the service's limit: at most 50% of the price", () => {
    const half = { ...config, services: { ...config.services, seva: { enabled: true, maxPercent: 50 } } };
    const p = plan(1000, 100_000, null, half);
    assert.deepEqual([p.discount, p.payable], [500, 500]);
  });
  it("the limit per payment", () => {
    const p = plan(10_000, 100_000, null, { ...config, maxPointsPerOrder: 300 });
    assert.deepEqual([p.points, p.discount], [300, 30]);
  });
  it("a service switched off takes no points", () => {
    const off = { ...config, services: { ...config.services, registration: { enabled: false, maxPercent: 50 } } };
    const p = plan(1100, 5000, null, off, "registration");
    assert.equal(p.allowed, false);
    assert.equal(p.payable, 1100);
  });
  it("another rate: 5 points = ₹1", () => {
    const p = plan(1100, 200, null, { ...config, pointsPerRupee: 5 });
    assert.deepEqual([p.points, p.discount, p.payable], [200, 40, 1060]);
  });
});

describe("wallet names and checks", () => {
  it("every kind of entry has the spec's transaction type", () => {
    for (const [kind, type] of Object.entries({
      welcome: "WELCOME_BONUS",
      bonus: "REFERRAL_BONUS",
      referral: "REFERRAL_REWARD",
      network: "MASTER_PLATFORM_REWARD",
      promotion: "PROMOTIONAL_REWARD",
      redemption: "POINTS_REDEMPTION",
      refund: "POINTS_REFUND",
      adjustment: "POINTS_ADJUSTMENT",
    }))
      assert.equal(TYPE_OF[kind], type);
  });
  it("the admin's limits are checked", () => {
    const ok = { pointsPerRupee: 10, minPoints: 10, maxPointsPerOrder: 10000, reserveMinutes: 30, services: { seva: { enabled: true, maxPercent: 50 } } };
    assert.ok(v.redemptionConfigSchema.safeParse(ok).success);
    assert.equal(v.redemptionConfigSchema.safeParse({ ...ok, pointsPerRupee: 0 }).success, false);
    assert.equal(v.redemptionConfigSchema.safeParse({ ...ok, services: { shop: { enabled: true, maxPercent: 50 } } }).success, false);
    assert.equal(v.redemptionConfigSchema.safeParse({ ...ok, services: { seva: { enabled: true, maxPercent: 120 } } }).success, false);
  });
  it("points on a payment must be a whole, non-negative number", () => {
    assert.ok(v.pointsField.safeParse(200).success);
    assert.ok(v.pointsField.safeParse(undefined).success);
    assert.equal(v.pointsField.safeParse(-5).success, false);
    assert.equal(v.pointsField.safeParse(2.5).success, false);
  });
});
