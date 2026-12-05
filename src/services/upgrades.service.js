import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";
import { ApiError } from "../utils/ApiError.js";
import { confirmPayment, createRazorpayOrder, refundRazorpayPayment, verifyPaymentSignature } from "./razorpay.service.js";
import { confirm as confirmPoints, planPayment, refund as refundPoints, release as releasePoints, reserve as reservePoints } from "./wallet.service.js";

/**
 * Member upgrades (migration 068). Everyone who registers is a normal member. A member picks a member level (National, State,
 * District, ... Village member), pays its fee, points may pay part of it, and the team approves or declines:
 *
 *   order()    the price is worked out here (the level's price, less what their current level cost); points are held
 *   paid()     the money is in (browser, webhook, or the team recording an offline payment): the points are spent, the
 *              request waits for the team, and the team sees it in the admin bell and menu
 *   approve()  only now does the person's level change
 *   decline()  the money goes back through Razorpay (or is marked for the team to return by hand) and so do the points
 *
 * The levels, their order and prices are the admin's (app_settings 'member_levels'); a request keeps the price it was made at.
 */

const SETTINGS_KEY = "member_levels";
export const PAYMENT_PURPOSE_UPGRADE = "member_upgrade";
const APP = "shyam_jagat";

/** Biggest first. The admin may rename them, change prices, switch them off, or add more. */
export const DEFAULT_LEVELS = [
  { key: "national", name: "National Member", hindi: "राष्ट्रीय सदस्य", price: 101000, enabled: true },
  { key: "state", name: "State Member", hindi: "प्रदेश सदस्य", price: 51000, enabled: true },
  { key: "district", name: "District Member", hindi: "जिला सदस्य", price: 31000, enabled: true },
  { key: "town", name: "Town Member", hindi: "नगर सदस्य", price: 21000, enabled: true },
  { key: "sector", name: "Sector Member", hindi: "सेक्टर सदस्य", price: 11000, enabled: true },
  { key: "society", name: "Society Member", hindi: "सोसाइटी सदस्य", price: 5100, enabled: true },
  { key: "colony", name: "Colony Member", hindi: "कॉलोनी सदस्य", price: 3100, enabled: true },
  { key: "village", name: "Village Member", hindi: "ग्राम सदस्य", price: 1100, enabled: true },
];

const isMissing = (error) => error?.code === "42P01" || error?.code === "42703";

/** The levels, biggest first, each with its rank (1 = the biggest). */
export async function readLevels() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [SETTINGS_KEY]).catch(() => []);
  const list = Array.isArray(row?.value?.levels) && row.value.levels.length ? row.value.levels : DEFAULT_LEVELS;
  return list.map((l, i) => ({
    key: String(l.key),
    name: String(l.name),
    hindi: l.hindi ? String(l.hindi) : null,
    price: Math.max(0, Math.floor(Number(l.price) || 0)),
    enabled: l.enabled !== false,
    description: l.description ? String(l.description) : null,
    rank: i + 1,
  }));
}

export async function saveLevels(levels, adminId) {
  const keys = new Set();
  for (const l of levels) {
    if (keys.has(l.key)) throw ApiError.badRequest(`Two levels have the key "${l.key}".`);
    keys.add(l.key);
  }
  const value = { levels: levels.map(({ key, name, hindi, price, enabled, description }) => ({ key, name, hindi: hindi || null, price, enabled, description: description || null })) };
  await sql(
    `INSERT INTO app_settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [SETTINGS_KEY, JSON.stringify(value), adminId],
  );
  await sql(
    `INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'upgrades.levels', 'settings', NULL, $2::jsonb)`,
    [adminId, JSON.stringify(value)],
  ).catch(() => {});
  return readLevels();
}

const levelOf = (levels, key) => levels.find((l) => l.key === key) ?? null;

/** What a person's current level is worth towards a bigger one: what they paid for it (its price when approved). */
async function creditFor(userId) {
  const [row] = await sql(
    `SELECT u.member_level, (SELECT amount + credit FROM member_upgrades m WHERE m.user_id = u.id AND m.status = 'approved' AND m.level_key = u.member_level ORDER BY decided_at DESC LIMIT 1) AS paid
       FROM users u WHERE u.id = $1`,
    [userId],
  );
  return { current: row?.member_level ?? null, credit: Number(row?.paid ?? 0) };
}

const publicRow = (row) => {
  const r = rowToEntity(row);
  return {
    id: r.id,
    level: r.levelKey,
    levelName: r.levelName,
    fromLevel: r.fromLevel,
    area: r.area,
    note: r.note,
    price: r.price,
    credit: r.credit,
    amount: r.amount,
    points: r.pointsRedeemed,
    discount: Number(r.pointsDiscount),
    payable: Number(r.payable),
    status: r.status,
    payMethod: r.payMethod,
    orderId: r.razorpayOrderId,
    paidAt: r.paidAt,
    refundStatus: r.refundStatus,
    refundedAmount: Number(r.refundedAmount ?? 0),
    adminNote: r.adminNote,
    decidedAt: r.decidedAt,
    createdAt: r.createdAt,
  };
};

/** The person's level, the levels they can move up to (with what each would cost them), and their requests. */
export async function myUpgrades(userId) {
  const levels = await readLevels();
  try {
    const { current, credit } = await creditFor(userId);
    const now = levelOf(levels, current);
    const rows = await sql(`SELECT * FROM member_upgrades WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [userId]);
    return {
      current: now ? { key: now.key, name: now.name, hindi: now.hindi } : current ? { key: current, name: current, hindi: null } : null,
      credit,
      paymentsPaused: env.paymentsPaused,
      levels: levels
        .filter((l) => l.enabled)
        .map((l) => ({ ...l, amount: Math.max(0, l.price - credit), available: !now || l.rank < now.rank })),
      requests: rows.map(publicRow),
      open: rows.map(publicRow).find((r) => r.status === "pending_payment" || r.status === "pending_approval") ?? null,
    };
  } catch (error) {
    if (!isMissing(error)) throw error;
    return { current: null, credit: 0, paymentsPaused: env.paymentsPaused, levels: levels.filter((l) => l.enabled).map((l) => ({ ...l, amount: l.price, available: true })), requests: [], open: null, unavailable: true };
  }
}

async function audit(actorId, action, entityId, detail) {
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'member_upgrade', $3, $4::jsonb)`, [
    actorId,
    action,
    entityId,
    JSON.stringify(detail ?? {}),
  ]).catch(() => {});
}

/** An unfinished request of theirs is dropped before a new one starts (its held points are let go). */
async function dropUnpaid(userId) {
  const rows = await sql(
    `UPDATE member_upgrades SET status = 'cancelled', failure_reason = COALESCE(failure_reason, 'Replaced by a new request')
      WHERE user_id = $1 AND status = 'pending_payment' RETURNING razorpay_order_id`,
    [userId],
  );
  for (const r of rows) if (r.razorpay_order_id) await releasePoints("upgrade", r.razorpay_order_id);
}

/**
 * Starts an upgrade. Online: a Razorpay order for what is left after points (held until the payment finishes). While online
 * payment is paused: the request is saved for the team to collect the fee offline (points can then not be used, as they would
 * be held for longer than a payment window).
 */
export async function order(user, { level: key, area, note, points }) {
  const levels = await readLevels();
  const level = levelOf(levels, key);
  if (!level || !level.enabled) throw ApiError.badRequest("This member level is not open just now.");
  const { current, credit } = await creditFor(user.id);
  const now = levelOf(levels, current);
  if (now && level.rank >= now.rank) throw ApiError.badRequest(`You are already a ${now.name}. Choose a bigger level to upgrade.`);
  const [waiting] = await sql(`SELECT id FROM member_upgrades WHERE user_id = $1 AND status = 'pending_approval'`, [user.id]);
  if (waiting) throw ApiError.conflict("Your earlier upgrade is waiting for the team's approval. You can ask for another once it is decided.");
  await dropUnpaid(user.id);

  const amount = Math.max(0, level.price - credit);
  const base = { userId: user.id, levelKey: level.key, levelName: level.name, fromLevel: current, area: area || null, note: note || null, price: level.price, credit, amount };

  // nothing to pay (their current level already covers it): straight to the team
  if (amount === 0) {
    const [row] = await sql(
      `INSERT INTO member_upgrades (user_id, level_key, level_name, from_level, area, note, price, credit, amount, payable, status, pay_method, paid_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, 'pending_approval', 'offline', NOW()) RETURNING *`,
      [base.userId, base.levelKey, base.levelName, base.fromLevel, base.area, base.note, base.price, base.credit],
    );
    return { request: publicRow(row), checkout: null };
  }

  if (env.paymentsPaused) {
    if (points) throw ApiError.badRequest("Points can be used when paying online. Online payment is paused just now: ask without points, and the team will collect the fee.");
    const [row] = await sql(
      `INSERT INTO member_upgrades (user_id, level_key, level_name, from_level, area, note, price, credit, amount, payable, status, pay_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::int, $9::int, 'pending_payment', 'offline') RETURNING *`,
      [base.userId, base.levelKey, base.levelName, base.fromLevel, base.area, base.note, base.price, base.credit, amount],
    );
    return { request: publicRow(row), checkout: null };
  }

  const plan = await planPayment(user, "upgrade", amount, points);
  const payable = plan ? plan.payable : amount;
  const receipt = `SJ-UPG-${user.id.slice(0, 8)}-${Date.now()}`;
  const rz = await createRazorpayOrder({
    amountInPaise: Math.round(payable * 100),
    receipt,
    notes: {
      app: APP,
      purpose: PAYMENT_PURPOSE_UPGRADE,
      user_id: user.id,
      level: level.key,
      ...(plan ? { amount: String(amount), points: String(plan.points), points_discount: String(plan.discount) } : {}),
    },
  });
  if (plan) await reservePoints(user.id, "upgrade", rz.id, plan);
  let row;
  try {
    [row] = await sql(
      `INSERT INTO member_upgrades (user_id, level_key, level_name, from_level, area, note, price, credit, amount, points_redeemed, points_discount, payable, status, pay_method, razorpay_order_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending_payment', 'online', $13) RETURNING *`,
      [base.userId, base.levelKey, base.levelName, base.fromLevel, base.area, base.note, base.price, base.credit, amount, plan?.points ?? 0, plan?.discount ?? 0, payable, rz.id],
    );
  } catch (error) {
    if (plan) await releasePoints("upgrade", rz.id);
    throw error;
  }
  return {
    request: publicRow(row),
    checkout: {
      orderId: rz.id,
      amount: rz.amount,
      currency: rz.currency,
      keyId: env.razorpay.keyId,
      label: `${level.name} upgrade`,
      prefill: { name: user.fullName, email: user.email, contact: user.mobile },
      price: amount,
      points: plan?.points ?? 0,
      discount: plan?.discount ?? 0,
      payable,
    },
  };
}

/** The money for an upgrade is in. Idempotent: the browser and the webhook may both report it. */
export async function markPaid(orderId, paymentId) {
  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'pending_approval', razorpay_payment_id = COALESCE($2, razorpay_payment_id), paid_at = COALESCE(paid_at, NOW()), failure_reason = NULL
      WHERE razorpay_order_id = $1 AND status IN ('pending_payment', 'cancelled') RETURNING *`,
    [orderId, paymentId ?? null],
  );
  if (!row) return null;
  if (row.points_redeemed > 0) await confirmPoints("upgrade", orderId);
  await NotificationModel.notify(row.user_id, {
    kind: "success",
    category: "payment",
    title: "Upgrade payment received",
    message: `We received your payment for ${row.level_name}. The team will look at your request and let you know. Your level changes once it is approved.`,
    link: "/profile#upgrade",
    dedupeKey: `upgrade-paid:${row.id}`,
  });
  return publicRow(row);
}

/** A payment attempt failed: the held points are free again; the request stays open so they can try again. */
export async function markFailed(orderId, reason) {
  await sql(`UPDATE member_upgrades SET failure_reason = $2 WHERE razorpay_order_id = $1 AND status = 'pending_payment'`, [orderId, reason ?? "Payment failed"]);
  await releasePoints("upgrade", orderId);
}

/** The browser says Razorpay Checkout finished: check the signature and Razorpay's own word before counting it. */
export async function verify(userId, { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature }) {
  const [row] = await sql(`SELECT * FROM member_upgrades WHERE razorpay_order_id = $1 AND user_id = $2`, [orderId, userId]);
  if (!row) throw ApiError.notFound("Upgrade not found.");
  if (!verifyPaymentSignature({ orderId, paymentId, signature })) {
    await markFailed(orderId, "Signature mismatch");
    throw ApiError.badRequest("The payment could not be verified.");
  }
  const check = await confirmPayment({ orderId, paymentId, amountInPaise: Math.round(Number(row.payable) * 100) });
  if (check.state === "mismatch") {
    await markFailed(orderId, "Payment did not match the order");
    throw ApiError.badRequest("The payment could not be verified.");
  }
  if (check.state !== "captured") return { confirming: true, request: publicRow(row) };
  return { confirming: false, request: (await markPaid(orderId, paymentId)) ?? publicRow(row) };
}

/** They drop a request they have not paid for (its held points are let go). */
export async function cancel(userId, id) {
  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'cancelled', failure_reason = 'Cancelled by the member' WHERE id = $1 AND user_id = $2 AND status = 'pending_payment' RETURNING *`,
    [id, userId],
  );
  if (!row) throw ApiError.badRequest("Only a request that has not been paid for can be cancelled.");
  if (row.razorpay_order_id) await releasePoints("upgrade", row.razorpay_order_id);
  return publicRow(row);
}

/* ───────── The team ───────── */

export async function adminList({ status = null, limit = 100 } = {}) {
  const rows = await sql(
    `SELECT m.*, u.full_name, u.email, u.mobile, u.avatar_url, d.full_name AS decided_by_name
       FROM member_upgrades m JOIN users u ON u.id = m.user_id LEFT JOIN users d ON d.id = m.decided_by
      WHERE ($1::text IS NULL OR m.status = $1)
      ORDER BY CASE m.status WHEN 'pending_approval' THEN 0 WHEN 'pending_payment' THEN 1 ELSE 2 END, m.created_at DESC
      LIMIT ${Math.min(500, Number(limit) || 100)}`,
    [status],
  );
  const [counts] = await sql(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approval,
            COUNT(*) FILTER (WHERE status = 'pending_payment')::int AS pending_payment,
            COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
            COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
            COALESCE(SUM(payable) FILTER (WHERE status = 'approved'), 0)::float AS collected,
            COALESCE(SUM(points_redeemed) FILTER (WHERE status = 'approved'), 0)::int AS points
       FROM member_upgrades`,
  );
  return {
    counts: { pendingApproval: counts.pending_approval, pendingPayment: counts.pending_payment, approved: counts.approved, rejected: counts.rejected, collected: counts.collected, points: counts.points },
    items: rows.map((r) => ({
      ...publicRow(r),
      user: { id: r.user_id, name: r.full_name, email: r.email, mobile: r.mobile, avatarUrl: r.avatar_url },
      decidedBy: r.decided_by_name,
      paymentId: r.razorpay_payment_id,
      offlineReference: r.offline_reference,
      failureReason: r.failure_reason,
    })),
  };
}

/** The team says yes: only now does the person's level change. */
export async function approve(id, adminId, note) {
  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'approved', decided_by = $2, decided_at = NOW(), admin_note = $3
      WHERE id = $1 AND status = 'pending_approval' RETURNING *`,
    [id, adminId, note || null],
  );
  if (!row) throw ApiError.badRequest("Only a paid request waiting for approval can be approved.");
  await sql(`UPDATE users SET member_level = $2, member_level_at = NOW() WHERE id = $1`, [row.user_id, row.level_key]);
  await audit(adminId, "upgrade.approve", row.id, { level: row.level_key, user: row.user_id });
  await NotificationModel.notify(row.user_id, {
    kind: "success",
    category: "system",
    title: `You are now a ${row.level_name}`,
    message: `Your upgrade to ${row.level_name}${row.area ? ` (${row.area})` : ""} was approved. Jai Shri Shyam!`,
    link: "/profile#upgrade",
    dedupeKey: `upgrade-approved:${row.id}`,
  });
  return publicRow(row);
}

/**
 * The team says no. Whatever was paid goes back: the money through Razorpay (an offline payment is marked for the team to
 * return by hand) and every point used. The person's level does not change.
 */
export async function decline(id, adminId, reason) {
  const [before] = await sql(`SELECT * FROM member_upgrades WHERE id = $1`, [id]);
  if (!before || !["pending_payment", "pending_approval"].includes(before.status)) throw ApiError.badRequest("Only an open request can be declined.");

  // the money first: if Razorpay refuses, nothing changes and the team can try again
  let refundId = null;
  let refundStatus = null;
  let refunded = 0;
  const paid = before.status === "pending_approval" && Number(before.payable) > 0;
  if (paid && before.pay_method === "online" && before.razorpay_payment_id) {
    const isMock = /^pay_mock_/.test(before.razorpay_payment_id);
    if (!isMock) {
      const r = await refundRazorpayPayment({
        paymentId: before.razorpay_payment_id,
        amountInPaise: Math.round(Number(before.payable) * 100),
        notes: { app: APP, purpose: "member_upgrade_refund", reason: String(reason).slice(0, 200) },
        receipt: `SJ-UPR-${Date.now().toString(36)}`,
      });
      refundId = r.id;
      refundStatus = r.status;
    } else refundStatus = "processed";
    refunded = Number(before.payable);
  } else if (paid) {
    refundStatus = "manual"; // paid offline: the team returns it by hand
    refunded = Number(before.payable);
  }

  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'rejected', decided_by = $2, decided_at = NOW(), admin_note = $3, refund_id = $4, refund_status = $5, refunded_amount = $6
      WHERE id = $1 AND status IN ('pending_payment', 'pending_approval') RETURNING *`,
    [id, adminId, reason, refundId, refundStatus, refunded],
  );
  if (!row) throw ApiError.conflict("This request was decided a moment ago. Please refresh.");

  // the points: held ones are let go, spent ones come back
  let pointsBack = 0;
  if (row.razorpay_order_id && row.points_redeemed > 0) {
    await releasePoints("upgrade", row.razorpay_order_id);
    pointsBack = await refundPoints("upgrade", row.razorpay_order_id, 1, { reason: `Points given back: ${row.level_name} upgrade declined`, adminId });
  }
  await audit(adminId, "upgrade.decline", row.id, { reason, refundId, refundStatus, refunded, pointsBack });
  const parts = [
    refunded > 0 ? (refundStatus === "manual" ? `₹${refunded.toLocaleString("en-IN")} you paid will be returned to you by the team` : `₹${refunded.toLocaleString("en-IN")} is on its way back to you (5 to 7 working days)`) : null,
    row.points_redeemed > 0 ? `${row.points_redeemed} points are back in your wallet` : null,
  ].filter(Boolean);
  await NotificationModel.notify(row.user_id, {
    kind: "warning",
    category: "system",
    title: `Upgrade to ${row.level_name} not approved`,
    message: `${reason}${parts.length ? ` ${parts.join(", and ")}.` : ""}`,
    link: "/profile#upgrade",
    dedupeKey: `upgrade-declined:${row.id}`,
  });
  return { ...publicRow(row), pointsBack };
}

/** The team collected the fee offline (while online payment is paused): the request goes to approval. */
export async function recordOffline(id, adminId, reference) {
  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'pending_approval', pay_method = 'offline', paid_at = NOW(), offline_reference = $2
      WHERE id = $1 AND status = 'pending_payment' AND razorpay_order_id IS NULL RETURNING *`,
    [id, reference],
  );
  if (!row) throw ApiError.badRequest("Only an unpaid request without an online payment can be marked paid here.");
  await audit(adminId, "upgrade.record_payment", row.id, { reference, amount: Number(row.payable) });
  return publicRow(row);
}

/** For the admin bell and menu: how many paid requests wait for a decision. */
export async function waitingCount() {
  const [row] = await sql(`SELECT COUNT(*)::int AS n FROM member_upgrades WHERE status = 'pending_approval'`).catch(() => [{ n: 0 }]);
  return row?.n ?? 0;
}

/** For the payment webhook: what an upgrade order must be paid (null = not an upgrade we know). */
export async function payableFor(orderId) {
  const [row] = await sql(`SELECT payable FROM member_upgrades WHERE razorpay_order_id = $1`, [orderId]).catch(() => []);
  return row ? Number(row.payable) : null;
}
