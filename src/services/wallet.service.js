import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { NotificationModel } from "../models/notification.model.js";
import { isMissingSchema } from "../models/referral.model.js";
import { COUNTED, ledgerOf, mainAccountId, readRules } from "./referrals.service.js";

/**
 * The points wallet (migration 067). There is one ledger for every point: `referral_ledger`. Earning rows (welcome, bonus,
 * referral, network, milestone, seva, promotion, adjustment) and spending rows (redemption, refund) live side by side, so a
 * balance is always one sum and never a second copy that can drift.
 *
 * Spending follows the payment, never the click:
 *   1. quote()   works out the discount on the server (the browser's numbers are never used)
 *   2. reserve() holds the points against the Razorpay order (status 'reserved'), only if they are really there
 *   3. confirm() when the payment succeeds: the points are spent ('credited')
 *      release() when it fails, or the reservation expires: the points are free again ('released')
 *   4. refund()  when a paid order is cancelled or refunded: the spent points come back ('refund' rows), in proportion
 * Each person's wallet is locked for the moment a reservation is checked and written, so two payments at the same time can
 * never spend the same points.
 */

const CONFIG_KEY = "points_redemption";

/** The paid services points can be used on, and their names for the admin. A service not listed here takes no points. */
export const SERVICES = {
  seva: "Seva bookings",
  registration: "Registration fee",
  upgrade: "Membership upgrade",
};

/**
 * pointsPerRupee: 1 point = ₹1. minPoints: the fewest points that can be used at once. maxPointsPerOrder: the most on one
 * payment. reserveMinutes: how long points stay held for an unfinished payment. services: per service, whether points can be
 * used and the largest share of its price they may cover.
 */
export const DEFAULT_CONFIG = {
  pointsPerRupee: 1,
  minPoints: 10,
  maxPointsPerOrder: 10_000,
  reserveMinutes: 30,
  services: {
    seva: { enabled: true, maxPercent: 50 },
    registration: { enabled: true, maxPercent: 50 },
    upgrade: { enabled: true, maxPercent: 50 },
  },
};

const intIn = (n, min, max, fallback) => (Number.isInteger(n) && n >= min && n <= max ? n : fallback);

export async function readConfig() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [CONFIG_KEY]).catch(() => []);
  const v = row?.value ?? {};
  const services = {};
  for (const key of Object.keys(SERVICES)) {
    const s = v.services?.[key] ?? {};
    const d = DEFAULT_CONFIG.services[key];
    services[key] = {
      enabled: typeof s.enabled === "boolean" ? s.enabled : d.enabled,
      maxPercent: Number.isFinite(Number(s.maxPercent)) && s.maxPercent >= 0 && s.maxPercent <= 100 ? Number(s.maxPercent) : d.maxPercent,
    };
  }
  return {
    pointsPerRupee: intIn(v.pointsPerRupee, 1, 10_000, DEFAULT_CONFIG.pointsPerRupee),
    minPoints: intIn(v.minPoints, 0, 1_000_000, DEFAULT_CONFIG.minPoints),
    maxPointsPerOrder: intIn(v.maxPointsPerOrder, 1, 100_000_000, DEFAULT_CONFIG.maxPointsPerOrder),
    reserveMinutes: intIn(v.reserveMinutes, 5, 24 * 60, DEFAULT_CONFIG.reserveMinutes),
    services,
  };
}

export async function saveConfig(config, adminId) {
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [CONFIG_KEY, JSON.stringify(config), adminId],
  );
  await audit(adminId, "points.config", null, config);
  return readConfig();
}

async function audit(actorId, action, entityId, detail) {
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'points', $3, $4::jsonb)`, [
    actorId ?? null,
    action,
    entityId ?? null,
    JSON.stringify(detail ?? {}),
  ]).catch(() => {});
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * The discount on one payment, worked out from the price, the points really available and the rules. Pure, so it can be
 * tested on its own. `wanted` null = as many as allowed. Discounts are whole rupees, and only the points that make them up
 * are used (205 points at 10 a rupee use 200 for ₹20). The amount left to pay is never below ₹1 (Razorpay's minimum).
 */
export function planRedemption({ price, available, wanted = null, config, service }) {
  const ppr = config.pointsPerRupee;
  const rules = config.services[service];
  const base = { price: round2(price), available: Math.max(0, available), pointsPerRupee: ppr, minPoints: config.minPoints, points: 0, discount: 0, payable: round2(price) };
  if (!rules?.enabled) return { ...base, maxPoints: 0, maxDiscount: 0, allowed: false, reason: "Points cannot be used for this payment." };

  const caps = [
    Math.floor((price * rules.maxPercent) / 100), // the service's limit
    Math.floor(price - 1), // something is always left to pay
    Math.floor(config.maxPointsPerOrder / ppr), // the limit per payment
    Math.floor(Math.max(0, available) / ppr), // what the person has
  ];
  const maxDiscount = Math.max(0, Math.min(...caps));
  const maxPoints = maxDiscount * ppr;
  const plan = { ...base, maxPoints, maxDiscount, allowed: maxPoints >= config.minPoints && maxPoints > 0 };
  if (!plan.allowed) {
    return { ...plan, reason: available < config.minPoints ? `At least ${config.minPoints} points are needed to use them.` : "Points cannot be used on this amount." };
  }

  const asked = wanted === null ? maxPoints : Math.max(0, Math.floor(wanted));
  if (asked === 0) return plan;
  if (asked < config.minPoints) return { ...plan, reason: `Use at least ${config.minPoints} points, or none.` , error: true };
  const discount = Math.min(Math.floor(asked / ppr), maxDiscount);
  return { ...plan, points: discount * ppr, discount, payable: round2(price - discount) };
}

/** Lets go of reservations whose payment never finished in time (their points become free again). */
export async function releaseExpired(userId = null) {
  return sql(
    `UPDATE referral_ledger SET status = 'released', settled_at = NOW()
      WHERE kind = 'redemption' AND status = 'reserved' AND expires_at < NOW() AND ($1::uuid IS NULL OR user_id = $1::uuid)
      RETURNING id`,
    [userId],
  ).catch((error) => {
    if (!isMissingSchema(error) && error?.code !== "42703") throw error;
    return [];
  });
}

/** SQL for "points free to spend now" for user $1: what counts, less what is held for unfinished payments. */
const AVAILABLE = `(SELECT COALESCE(SUM(l.points) FILTER (WHERE ${COUNTED}), 0)
                        + COALESCE(SUM(l.points) FILTER (WHERE l.status = 'reserved' AND (l.expires_at IS NULL OR l.expires_at > NOW())), 0)
                     FROM referral_ledger l WHERE l.user_id = $1::uuid)`;

/**
 * A person's wallet: everything earned, spent, given back, held and free to spend, plus what a point is worth.
 */
export async function walletOf(userId) {
  await releaseExpired(userId);
  const config = await readConfig();
  const [row] = await sql(
    `SELECT ROUND(COALESCE(SUM(l.points) FILTER (WHERE ${COUNTED}), 0), 3)::float8 AS balance,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE ${COUNTED} AND l.points > 0 AND l.kind <> 'refund'), 0), 3)::float8 AS earned,
            ROUND(COALESCE(-SUM(l.points) FILTER (WHERE l.status = 'credited' AND l.kind = 'redemption'), 0), 3)::float8 AS spent,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE l.status = 'credited' AND l.kind = 'refund'), 0), 3)::float8 AS refunded,
            ROUND(COALESCE(-SUM(l.points) FILTER (WHERE l.status = 'reserved' AND (l.expires_at IS NULL OR l.expires_at > NOW())), 0), 3)::float8 AS reserved,
            COALESCE(-SUM(l.discount_rupees) FILTER (WHERE l.status = 'credited' AND l.kind = 'refund'), 0)
              + COALESCE(SUM(l.discount_rupees) FILTER (WHERE l.status = 'credited' AND l.kind = 'redemption'), 0) AS saved
       FROM referral_ledger l WHERE l.user_id = $1`,
    [userId],
  );
  const available = Math.max(0, row.balance - row.reserved);
  return {
    earned: row.earned,
    available,
    redeemed: Math.max(0, row.spent - row.refunded),
    reserved: row.reserved,
    balance: row.balance,
    saved: Number(row.saved ?? 0),
    availableValue: Math.floor(available / config.pointsPerRupee),
    pointsPerRupee: config.pointsPerRupee,
    minPoints: config.minPoints,
    maxPointsPerOrder: config.maxPointsPerOrder,
    services: Object.fromEntries(Object.entries(config.services).map(([key, s]) => [key, { ...s, label: SERVICES[key] }])),
  };
}

/** The discount a person can have on a payment of `price` for `service`, worked out from their real balance. */
export async function quote(userId, service, price, wanted = null) {
  if (!SERVICES[service]) throw ApiError.badRequest("Unknown service.");
  if (!(price > 0)) throw ApiError.badRequest("Give the price.");
  const [wallet, config] = await Promise.all([walletOf(userId), readConfig()]);
  return planRedemption({ price, available: wallet.available, wanted, config, service });
}

/**
 * For a payment endpoint: the discount for the points a person asked to use, worked out again on the server. Null when no
 * points were asked for (the payment goes on at full price). Throws when they cannot be used, so nobody pays a price they
 * did not expect.
 */
export async function planPayment(user, service, price, points) {
  if (!points) return null;
  if (!user) throw ApiError.unauthorized("Please sign in to use your points.");
  const plan = await quote(user.id, service, price, points);
  if (plan.error || !plan.allowed || !(plan.points > 0)) throw ApiError.badRequest(plan.reason ?? "These points cannot be used on this payment.");
  return plan;
}

/**
 * Holds `plan.points` for one order. Inside one transaction the person's wallet is locked, then the row is written only if
 * the points are still free, so a second payment at the same moment finds them taken. Throws 409 if they are not there.
 */
export async function reserve(userId, service, orderId, plan) {
  if (!(plan.points > 0)) return null;
  const config = await readConfig();
  const [, rows] = await sql.transaction([
    sql(`SELECT pg_advisory_xact_lock(hashtext('wallet:' || $1::text))`, [userId]),
    sql(
      `INSERT INTO referral_ledger (user_id, kind, points, reason, credit_key, status, order_service, order_id, discount_rupees, expires_at)
       SELECT $1::uuid, 'redemption', -$2::int, $3, 'redeem:' || $4 || ':' || $5, 'reserved', $4, $5, $6, NOW() + make_interval(mins => $7::int)
        WHERE ${AVAILABLE} >= $2::int
       RETURNING id`,
      [userId, plan.points, `Used for a discount of ₹${plan.discount} (${SERVICES[service]})`, service, orderId, plan.discount, config.reserveMinutes],
    ),
  ]);
  if (!rows?.length) throw ApiError.conflict("Your points were just used for another payment. Please check your balance and try again.");
  return rows[0];
}

/**
 * The payment for this order succeeded: its points are spent. Also settles a reservation that had expired or was released by
 * an earlier failed attempt on the same order (Razorpay lets a person retry), because the discount was given. Idempotent.
 */
export async function confirm(service, orderId) {
  const rows = await sql(
    `UPDATE referral_ledger SET status = 'credited', settled_at = NOW(), expires_at = NULL
      WHERE kind = 'redemption' AND order_service = $1 AND order_id = $2 AND status IN ('reserved', 'released')
      RETURNING user_id, points::float8 AS points, discount_rupees`,
    [service, orderId],
  ).catch((error) => {
    if (!isMissingSchema(error) && error?.code !== "42703") throw error;
    return [];
  });
  for (const r of rows) {
    await NotificationModel.notify(r.user_id, {
      kind: "success",
      category: "payment",
      title: `${-r.points} points used`,
      message: `You saved ₹${Number(r.discount_rupees).toLocaleString("en-IN")} on your ${SERVICES[service]?.toLowerCase() ?? "payment"} with your points.`,
      link: "/profile#points",
      dedupeKey: `points-used:${service}:${orderId}`,
    }).catch(() => {});
  }
  return rows[0] ?? null;
}

/** The payment failed or was abandoned: the held points are free again. A spent (credited) row is never touched here. */
export async function release(service, orderId) {
  const rows = await sql(
    `UPDATE referral_ledger SET status = 'released', settled_at = NOW()
      WHERE kind = 'redemption' AND order_service = $1 AND order_id = $2 AND status = 'reserved' RETURNING id`,
    [service, orderId],
  ).catch((error) => {
    if (!isMissingSchema(error) && error?.code !== "42703") throw error;
    return [];
  });
  return rows.length > 0;
}

/**
 * A paid order was cancelled or (partly) refunded. `share` is how much of the order has now been refunded in all (0 to 1):
 * that share of its spent points is given back, less what was already given back, so calling it again (the admin's click and
 * Razorpay's webhook) never gives twice. A full refund gives every point back. Returns the points given back now.
 */
export async function refund(service, orderId, share, { reason, adminId = null } = {}) {
  const part = Math.min(1, Math.max(0, Number(share) || 0));
  if (part <= 0) return 0;
  const config = await readConfig();
  const [, rows] = await sql.transaction([
    sql(`SELECT pg_advisory_xact_lock(hashtext('wallet-order:' || $1 || ':' || $2))`, [service, orderId]),
    sql(
      `WITH spent AS (
         SELECT user_id, -points AS points FROM referral_ledger
          WHERE kind = 'redemption' AND status = 'credited' AND order_service = $1 AND order_id = $2
       ),
       back AS (
         SELECT COALESCE(SUM(points), 0)::int AS points, COUNT(*)::int AS n FROM referral_ledger
          WHERE kind = 'refund' AND status = 'credited' AND order_service = $1 AND order_id = $2
       ),
       give AS (SELECT s.user_id, LEAST(s.points, ROUND(s.points * $3::numeric)::int) - b.points AS points, b.n FROM spent s, back b)
       INSERT INTO referral_ledger (user_id, kind, points, reason, credit_key, order_service, order_id, discount_rupees, admin_id)
       SELECT g.user_id, 'refund', g.points, $4, 'refund:' || $1 || ':' || $2 || ':' || (g.n + 1), $1, $2, ROUND(g.points::numeric / $6, 2), $5
         FROM give g WHERE g.points > 0
       RETURNING user_id, points::float8 AS points`,
      [service, orderId, part, reason || `Points given back: ${SERVICES[service] ?? "payment"} refunded`, adminId, config.pointsPerRupee],
    ),
  ]);
  const row = rows?.[0];
  if (!row) return 0;
  if (adminId) await audit(adminId, "points.refund", row.user_id, { service, orderId, share: part, points: row.points, reason });
  await NotificationModel.notify(row.user_id, {
    kind: "info",
    category: "payment",
    title: `${row.points} points given back`,
    message: `Your ${SERVICES[service]?.toLowerCase() ?? "payment"} was ${part >= 1 ? "cancelled or refunded" : "partly refunded"}, so the points you used are back in your wallet.`,
    link: "/profile#points",
    dedupeKey: `points-back:${service}:${orderId}:${Math.round(part * 1000)}`,
  }).catch(() => {});
  return row.points;
}

/** The spec's names for each kind of wallet entry (shown in histories and exports). */
export const TYPE_OF = {
  welcome: "WELCOME_BONUS",
  bonus: "REFERRAL_BONUS",
  referral: "REFERRAL_REWARD",
  network: "MASTER_PLATFORM_REWARD",
  promotion: "PROMOTIONAL_REWARD",
  milestone: "MILESTONE_REWARD",
  seva: "SEVA_REWARD",
  redemption: "POINTS_REDEMPTION",
  refund: "POINTS_REFUND",
  adjustment: "POINTS_ADJUSTMENT",
};

/** A person's wallet history, newest first, every entry with its type, order and rupee value. */
export async function historyOf(userId, options = {}) {
  const rows = await ledgerOf(userId, options);
  return rows.map((r) => ({ ...r, type: TYPE_OF[r.kind] ?? r.kind.toUpperCase() }));
}

/* ───────── The admin ───────── */

const PERIODS = {
  day: { step: "day", count: 30, label: "YYYY-MM-DD" },
  week: { step: "week", count: 12, label: "IYYY-\"W\"IW" },
  month: { step: "month", count: 12, label: "YYYY-MM" },
};

/**
 * The rewards at a glance: totals by kind, points spent and the rupees they saved, points still unspent, the main account's
 * earnings and its latest entries, and earned/spent per day, week or month.
 */
export async function rewardStats(period = "day") {
  const p = PERIODS[period] ?? PERIODS.day;
  const rules = await readRules();
  const main = await mainAccountId(rules);
  const [totals] = await sql(
    `SELECT (SELECT COUNT(*)::int FROM users WHERE deleted_at IS NULL) AS users,
            -- the main account's referral points: its old flat platform rewards, and what it earns through the chain now
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE (l.kind = 'network' OR (l.kind = 'referral' AND l.user_id = $1::uuid)) AND ${COUNTED}), 0), 3)::float8 AS master,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE l.kind = 'referral' AND l.user_id IS DISTINCT FROM $1::uuid AND ${COUNTED}), 0), 3)::float8 AS referral,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE l.kind = 'welcome' AND ${COUNTED}), 0), 3)::float8 AS welcome,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE l.kind = 'bonus' AND ${COUNTED}), 0), 3)::float8 AS bonus,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE l.kind IN ('milestone', 'seva', 'promotion') AND ${COUNTED}), 0), 3)::float8 AS other,
            ROUND(COALESCE(-SUM(l.points) FILTER (WHERE l.kind = 'redemption' AND l.status = 'credited'), 0), 3)::float8 AS spent,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE l.kind = 'refund' AND l.status = 'credited'), 0), 3)::float8 AS refunded,
            COALESCE(SUM(l.discount_rupees) FILTER (WHERE l.kind = 'redemption' AND l.status = 'credited'), 0)
              - COALESCE(SUM(l.discount_rupees) FILTER (WHERE l.kind = 'refund' AND l.status = 'credited'), 0) AS discount,
            ROUND(COALESCE(-SUM(l.points) FILTER (WHERE l.status = 'reserved' AND (l.expires_at IS NULL OR l.expires_at > NOW())), 0), 3)::float8 AS reserved,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE ${COUNTED} AND l.user_id IS DISTINCT FROM $1::uuid), 0), 3)::float8 AS outstanding
       FROM referral_ledger l`,
    [main],
  );
  const series = await sql(
    `WITH buckets AS (
       SELECT generate_series(date_trunc('${p.step}', NOW()) - INTERVAL '${p.count - 1} ${p.step}', date_trunc('${p.step}', NOW()), INTERVAL '1 ${p.step}') AS at
     )
     SELECT to_char(b.at, '${p.label}') AS label,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE l.points > 0 AND l.kind NOT IN ('refund') AND ${COUNTED}), 0), 3)::float8 AS earned,
            ROUND(COALESCE(SUM(l.points) FILTER (WHERE (l.kind = 'network' OR (l.kind = 'referral' AND l.user_id = $1::uuid)) AND ${COUNTED}), 0), 3)::float8 AS master,
            ROUND(COALESCE(-SUM(l.points) FILTER (WHERE l.kind = 'redemption' AND l.status = 'credited'), 0), 3)::float8 AS spent,
            COUNT(DISTINCT l.related_user_id) FILTER (WHERE l.kind = 'network' OR (l.kind = 'referral' AND l.user_id = $1::uuid))::int AS registrations
       FROM buckets b
       LEFT JOIN referral_ledger l ON date_trunc('${p.step}', l.created_at) = b.at
      GROUP BY b.at ORDER BY b.at`,
    [main],
  );
  const masterHistory = main ? (await historyOf(main, { limit: 20, forAdmin: true })) : [];
  const config = await readConfig();
  return {
    totals: {
      users: totals.users,
      masterPoints: totals.master,
      referralRewards: totals.referral,
      welcomeBonuses: totals.welcome,
      referralBonuses: totals.bonus,
      otherRewards: totals.other,
      pointsRedeemed: Math.max(0, totals.spent - totals.refunded),
      discountRupees: Number(totals.discount ?? 0),
      reservedPoints: totals.reserved,
      outstandingPoints: Math.max(0, totals.outstanding - totals.reserved),
      outstandingValue: Math.floor(Math.max(0, totals.outstanding - totals.reserved) / config.pointsPerRupee),
    },
    period,
    series,
    mainAccount: main ? { id: main, name: (await sql(`SELECT full_name FROM users WHERE id = $1`, [main]))[0]?.full_name ?? null } : null,
    masterHistory,
    config,
    rules: { welcomePoints: rules.welcomePoints, referralBonusPoints: rules.referralBonusPoints, directPoints: rules.levelPoints[0] ?? 0 },
  };
}
