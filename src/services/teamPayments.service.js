import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { PAYMENT_APP } from "../config/plans.js";
import { ApiError } from "../utils/ApiError.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";
import { syncTeamCertificates } from "./certificates.service.js";
import { confirmPayment, createRazorpayOrder, razorpayConfigured, refundRazorpayPayment, verifyPaymentSignature } from "./razorpay.service.js";
import {
  LIVE,
  advancePaid,
  audit,
  availableDesignations,
  balanceOf,
  findBody,
  findDesignation,
  findPlan,
  historyEntry,
  missingSchema,
  quote,
} from "./teams.service.js";

/**
 * Team payments (migration 061): which payment pays for what, designation changes with their own price, paying online,
 * refunds and discounts. A designation changes only after it is paid (or waived) and approved; a payment, once made, is
 * never altered: a refund is recorded beside it.
 */

const entity = (row) => rowToEntity(row);
export const TEAM_PURPOSE = "team_fee";
export const OPEN_CHANGE = ["offered", "awaiting_payment", "awaiting_approval"];

/* ───────── The allocation ledger ───────── */

/**
 * Shares payments out over charges, oldest payment to the first charge, and so on. What is left over is "credit" (paid
 * ahead, or more than the charges now come to). Pure: the same inputs always give the same ledger.
 */
export function allocate(payments, charges) {
  const rows = [];
  const left = charges.map((c) => ({ ...c, open: Math.max(0, c.amount) }));
  for (const p of payments) {
    let money = p.amount;
    for (const c of left) {
      if (money <= 0) break;
      if (c.open <= 0) continue;
      const take = Math.min(money, c.open);
      rows.push({ source: p.source, paymentId: p.id, charge: c.charge, appointmentId: c.appointmentId ?? null, label: c.label, amount: take });
      c.open -= take;
      money -= take;
    }
    if (money > 0) rows.push({ source: p.source, paymentId: p.id, charge: "credit", appointmentId: null, label: "Credit on the account", amount: money });
  }
  return rows;
}

/** What a person is charged: their membership category (the dearest held), then each designation, oldest first. */
async function chargesOf(userId) {
  const [plan] = await sql(
    `SELECT GREATEST(
              COALESCE((SELECT p.fee FROM users u JOIN membership_plans p ON p.id = u.membership_plan_id WHERE u.id = $1), 0),
              COALESCE((SELECT MAX(a.plan_fee) FROM team_appointments a WHERE a.user_id = $1 AND a.status = ANY($2::text[]) AND NOT a.complimentary), 0)
            )::int AS fee,
            (SELECT p.name FROM users u JOIN membership_plans p ON p.id = u.membership_plan_id WHERE u.id = $1) AS name`,
    [userId, LIVE],
  );
  const designations = await sql(
    `SELECT a.id, GREATEST(a.designation_fee - a.discount, 0)::int AS fee, d.name, b.name AS body
       FROM team_appointments a JOIN designations d ON d.id = a.designation_id JOIN org_bodies b ON b.id = a.body_id
      WHERE a.user_id = $1 AND a.status = ANY($2::text[]) AND NOT a.complimentary
      ORDER BY a.created_at`,
    [userId, LIVE],
  );
  return [
    ...(plan.fee > 0 ? [{ charge: "membership", label: `Membership${plan.name ? `: ${plan.name}` : ""}`, amount: plan.fee }] : []),
    ...designations.filter((d) => d.fee > 0).map((d) => ({ charge: "designation", appointmentId: d.id, label: `${d.name}, ${d.body}`, amount: d.fee })),
  ];
}

/** Every verified payment, net of refunds, oldest first. */
async function paymentsOf(userId) {
  const rows = await sql(
    `SELECT 'joining' AS source, p.id, COALESCE(p.net_amount_in_rupees, p.amount_in_rupees)::int AS amount, COALESCE(p.paid_at, p.created_at) AS at
       FROM registration_payments p WHERE p.user_id = $1 AND p.status = 'paid'
     UNION ALL
     SELECT 'team', r.id, (r.amount - r.refunded_amount)::int, r.received_at FROM payment_records r WHERE r.user_id = $1 AND r.status IN ('verified', 'refunded')
     ORDER BY at`,
    [userId],
  );
  return rows.filter((r) => r.amount > 0);
}

/** Works the ledger out again for one person, in one transaction. Silently skipped before migration 061. */
export async function rebuildAllocations(userId) {
  try {
    const rows = allocate(await paymentsOf(userId), await chargesOf(userId));
    await sql.transaction([
      sql(`DELETE FROM payment_allocations WHERE user_id = $1`, [userId]),
      ...rows.map((r) =>
        sql(`INSERT INTO payment_allocations (user_id, payment_source, payment_id, charge, appointment_id, label, amount) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
          userId,
          r.source,
          r.paymentId,
          r.charge,
          r.appointmentId,
          r.label,
          r.amount,
        ]),
      ),
    ]);
    return rows;
  } catch (error) {
    if (missingSchema(error)) return [];
    throw error;
  }
}

/* ───────── Designation changes ───────── */

async function findChange(id) {
  const [row] = await sql(
    `SELECT c.*, d.name AS to_designation, d.validity_months, b.name AS to_body, p.name AS to_plan, p.fee AS to_plan_fee,
            od.name AS from_designation, ob.name AS from_body, a.status AS appointment_status, a.plan_id AS appointment_plan_id
       FROM designation_change_requests c
       JOIN designations d ON d.id = c.to_designation_id
       JOIN org_bodies b ON b.id = c.to_body_id
       LEFT JOIN membership_plans p ON p.id = c.to_plan_id
       JOIN team_appointments a ON a.id = c.appointment_id
       JOIN designations od ON od.id = a.designation_id
       JOIN org_bodies ob ON ob.id = a.body_id
      WHERE c.id = $1`,
    [id],
  );
  return entity(row);
}

/**
 * What a change costs now: everything the person holds with this appointment's designation replaced by the new one, less every
 * verified payment and what the team waived. Worked out afresh each time, so a payment made meanwhile is counted.
 */
export async function changeQuote(change) {
  const designation = await findDesignation(change.toDesignationId);
  const plan = (await findPlan(change.toPlanId)) ?? (await findPlan(change.appointmentPlanId));
  const q = await quote({ userId: change.userId, designation: { ...designation, fee: change.newFee }, plan, excludeId: change.appointmentId });
  const due = Math.max(0, q.due - (change.waived ?? 0));
  return {
    ...q,
    lines: [...q.lines, ...(change.waived ? [{ key: "waived", label: `Waived by the team${change.waiveReason ? `: ${change.waiveReason}` : ""}`, amount: -change.waived }] : [])],
    due,
  };
}

const CHANGE_LINK = "/profile#team";

/**
 * Asks for a change (a person, for their own appointment) or offers one (the team). The price is shown at once; nothing about the
 * appointment changes yet.
 */
export async function createChange({ userId, appointmentId, toDesignationId, toBodyId, toPlanId, reason }, { by, adminId = null }) {
  const [a] = await sql(`SELECT * FROM team_appointments WHERE id = $1`, [appointmentId]);
  if (!a || (by === "user" && a.user_id !== userId)) throw ApiError.notFound("Appointment not found.");
  if (a.status !== "approved") throw ApiError.badRequest("Only an active appointment can be changed.");
  const body = await findBody(toBodyId ?? a.body_id);
  const designation = await findDesignation(toDesignationId);
  if (!body || !designation) throw ApiError.badRequest("Choose the new designation.");
  if (!designation.teams.includes(body.team)) throw ApiError.badRequest(`${designation.name} is not a designation of this team.`);
  if (designation.bodyTypes.length && !designation.bodyTypes.includes(body.type)) throw ApiError.badRequest(`${designation.name} is for these bodies only: ${designation.bodyTypes.join(", ")}.`);
  if (designation.id === a.designation_id && body.id === a.body_id && !toPlanId) throw ApiError.badRequest("That is the designation already held.");
  if (by === "user") {
    if (!designation.isActive) throw ApiError.badRequest("This designation is not open.");
    const open = await availableDesignations(body.id);
    if (!open.some((d) => d.id === designation.id)) throw ApiError.conflict(`There is no place left for ${designation.name} in ${body.name}.`);
  }
  const plan = toPlanId ? await findPlan(toPlanId) : null;
  if (toPlanId && !plan) throw ApiError.badRequest("Choose a membership category.");

  const draft = { userId: a.user_id, appointmentId: a.id, toDesignationId: designation.id, toPlanId: plan?.id ?? null, appointmentPlanId: a.plan_id, newFee: designation.fee, waived: 0 };
  const q = await changeQuote(draft);
  // the team offering it has approved it already; a person asking needs the designation's approval
  const requiresApproval = by === "user" ? designation.requiresApproval : false;
  const status = by === "admin" ? "offered" : q.due > 0 ? "awaiting_payment" : "awaiting_approval";
  const [row] = await sql(
    `INSERT INTO designation_change_requests (user_id, appointment_id, to_designation_id, to_body_id, to_plan_id, initiated_by, reason, status, old_fee, new_fee, plan_fee,
                                              paid_before, due, requires_approval, decided_by, history)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb) RETURNING id`,
    [a.user_id, a.id, designation.id, body.id, plan?.id ?? null, by, reason ?? null, status, a.designation_fee, designation.fee, q.planFee, q.paid, q.due, requiresApproval, adminId, historyEntry(by, "created", { due: q.due })],
  ).catch((error) => {
    if (error?.code === "23505") throw ApiError.conflict("There is already an open change for this appointment.");
    throw error;
  });
  if (adminId) await audit(adminId, "team.change.offer", "designation_change", row.id, { appointmentId, to: designation.name, due: q.due });

  if (by === "admin") {
    await NotificationModel.notify(a.user_id, {
      kind: "info",
      category: "registration",
      title: `New designation offered: ${designation.name}`,
      message: `${reason ? `${reason} ` : ""}${q.due > 0 ? `₹${q.due.toLocaleString("en-IN")} is to be paid after what you already paid.` : "Nothing more is to be paid."} Open your team page to accept or decline.`,
      link: CHANGE_LINK,
      dedupeKey: `team-change:${row.id}`,
      data: { type: "change_offer", changeId: row.id },
    }).catch(() => {});
  } else if (status === "awaiting_approval" && !requiresApproval) {
    await complete(row.id, "user");
  }
  return findChange(row.id);
}

/** The person accepts an offer. */
export async function acceptChange(userId, id) {
  const change = await findChange(id);
  if (!change || change.userId !== userId) throw ApiError.notFound("Not found.");
  if (change.status !== "offered") throw ApiError.badRequest("This offer is no longer open.");
  await setStatus(id, "awaiting_payment", "user", "accepted");
  return advanceChange(id, "user");
}

/** The person says no (to an offer, or to their own unpaid request). Their designation stays as it is. */
export async function declineChange(userId, id) {
  const [row] = await sql(
    `UPDATE designation_change_requests SET status = 'declined', history = history || $3::jsonb
      WHERE id = $1 AND user_id = $2 AND status IN ('offered', 'awaiting_payment') RETURNING id`,
    [id, userId, historyEntry("user", "declined")],
  );
  if (!row) throw ApiError.notFound("There is no open offer to decline.");
  return findChange(id);
}

export async function cancelChange(id, adminId, reason) {
  const [row] = await sql(
    `UPDATE designation_change_requests SET status = 'cancelled', decided_by = $2, decided_at = NOW(), history = history || $3::jsonb
      WHERE id = $1 AND status = ANY($4::text[]) RETURNING user_id`,
    [id, adminId, historyEntry("admin", "cancelled", { reason }), OPEN_CHANGE],
  );
  if (!row) throw ApiError.notFound("No open change found.");
  await audit(adminId, "team.change.cancel", "designation_change", id, { reason });
  await NotificationModel.notify(row.user_id, { kind: "info", category: "registration", title: "Designation change withdrawn", message: reason || "The team has withdrawn this change. Your designation stays as it is.", link: CHANGE_LINK, dedupeKey: `team-change-cancel:${id}` }).catch(() => {});
  return findChange(id);
}

/** The team waives what is left to pay for a change, with a reason. */
export async function waiveChange(id, reason, adminId) {
  const change = await findChange(id);
  if (!change || !OPEN_CHANGE.includes(change.status)) throw ApiError.notFound("No open change found.");
  const { due } = await changeQuote(change);
  if (due <= 0) throw ApiError.badRequest("Nothing is left to pay for this change.");
  await sql(`UPDATE designation_change_requests SET waived = waived + $2, waive_reason = $3, history = history || $4::jsonb WHERE id = $1`, [id, due, reason, historyEntry("admin", "waived", { amount: due, reason })]);
  await audit(adminId, "team.change.waive", "designation_change", id, { amount: due, reason });
  return change.status === "offered" ? findChange(id) : advanceChange(id, "admin");
}

/** The team approves a change that is paid for (or waived). */
export async function approveChange(id, adminId) {
  const change = await findChange(id);
  if (!change || !["awaiting_payment", "awaiting_approval"].includes(change.status)) throw ApiError.notFound("No change waiting for approval.");
  const { due } = await changeQuote(change);
  if (due > 0) throw ApiError.conflict(`₹${due.toLocaleString("en-IN")} is still to be paid for this change. Record the payment or waive it first.`);
  await audit(adminId, "team.change.approve", "designation_change", id);
  return complete(id, "admin", adminId);
}

async function setStatus(id, status, by, action) {
  await sql(`UPDATE designation_change_requests SET status = $2, history = history || $3::jsonb WHERE id = $1`, [id, status, historyEntry(by, action)]);
}

/** Moves a change on once it is paid: to approval, or straight to done when no approval is needed. */
export async function advanceChange(id, by) {
  const change = await findChange(id);
  if (!change || !["awaiting_payment", "awaiting_approval"].includes(change.status)) return change;
  const { due } = await changeQuote(change);
  if (due > 0) {
    if (change.status !== "awaiting_payment") await setStatus(id, "awaiting_payment", by, "payment due");
    return findChange(id);
  }
  if (change.requiresApproval) {
    if (change.status !== "awaiting_approval") await setStatus(id, "awaiting_approval", by, "paid");
    return findChange(id);
  }
  return complete(id, by);
}

/** Makes the change: the appointment takes the new designation (and body and category), its fee and its validity. */
async function complete(id, by, adminId = null) {
  const change = await findChange(id);
  if (change.appointmentStatus !== "approved") throw ApiError.conflict("The appointment is no longer active, so it cannot be changed.");
  await sql.transaction([
    sql(
      `UPDATE team_appointments
          SET designation_id = $2, body_id = $3, team = (SELECT team FROM org_bodies WHERE id = $3), plan_id = COALESCE($4, plan_id),
              designation_fee = $5, plan_fee = CASE WHEN $4::uuid IS NULL THEN plan_fee ELSE $6 END, discount = $7, discount_reason = $8,
              valid_until = CASE WHEN $9::int IS NULL THEN NULL ELSE NOW() + make_interval(months => $9::int) END,
              history = history || $10::jsonb
        WHERE id = $1`,
      [
        change.appointmentId,
        change.toDesignationId,
        change.toBodyId,
        change.toPlanId,
        change.newFee,
        change.planFee,
        Math.min(change.waived, change.newFee),
        change.waived ? change.waiveReason : null,
        change.validityMonths ?? null,
        historyEntry(by, "changed", { from: change.fromDesignation, to: change.toDesignation, request: id }),
      ],
    ),
    sql(`UPDATE designation_change_requests SET status = 'completed', decided_by = COALESCE($2, decided_by), decided_at = NOW(), history = history || $3::jsonb WHERE id = $1`, [
      id,
      adminId,
      historyEntry(by, "completed"),
    ]),
    ...(change.toPlanId ? [sql(`UPDATE users SET membership_plan_id = $2 WHERE id = $1`, [change.userId, change.toPlanId])] : []),
  ]);
  await rebuildAllocations(change.userId);
  // the appointment certificate is replaced by one for the new designation
  await syncTeamCertificates(change.userId);
  await NotificationModel.notify(change.userId, {
    kind: "success",
    category: "registration",
    title: `You are now ${change.toDesignation}`,
    message: `Your designation in ${change.toBody} is updated. Jai Shri Shyam!`,
    link: CHANGE_LINK,
    dedupeKey: `team-change-done:${id}`,
  }).catch(() => {});
  return findChange(id);
}

/** Changes for the admin's list, or one person's (newest first), each with what is left to pay now. */
export async function listChanges({ userId = null, status = null } = {}) {
  const rows = await sql(
    `SELECT c.id FROM designation_change_requests c
      WHERE ($1::uuid IS NULL OR c.user_id = $1) AND ($2::text IS NULL OR c.status = $2 OR ($2 = 'open' AND c.status = ANY($3::text[])))
      ORDER BY c.created_at DESC LIMIT 500`,
    [userId, status, OPEN_CHANGE],
  );
  const out = [];
  for (const { id } of rows) {
    const change = await findChange(id);
    const q = OPEN_CHANGE.includes(change.status) ? await changeQuote(change) : null;
    const [u] = await sql(`SELECT full_name, mobile, email FROM users WHERE id = $1`, [change.userId]);
    out.push({ ...change, fullName: u?.full_name, mobile: u?.mobile, email: u?.email, quote: q });
  }
  return out;
}

/* ───────── Paying online ───────── */

export const onlinePaymentOpen = () => !env.paymentsPaused && razorpayConfigured();

/**
 * Starts an online payment for what is owed: on an application (`appointmentId`) or on a change (`changeId`). The amount
 * is worked out here, never taken from the browser.
 */
export async function startPayment(user, { appointmentId, changeId }) {
  if (!onlinePaymentOpen()) throw ApiError.serviceUnavailable("Online payment opens soon. The team will contact you to collect it (cash, UPI or bank transfer).");
  let due = 0;
  let label = "Shyam Jagat Foundation team fee";
  if (changeId) {
    const change = await findChange(changeId);
    if (!change || change.userId !== user.id || change.status !== "awaiting_payment") throw ApiError.notFound("There is nothing to pay for this change.");
    due = (await changeQuote(change)).due;
    label = `Designation: ${change.toDesignation}`;
  } else {
    const [a] = await sql(`SELECT a.id, d.name FROM team_appointments a JOIN designations d ON d.id = a.designation_id WHERE a.id = $1 AND a.user_id = $2 AND a.status = 'pending_payment'`, [appointmentId, user.id]);
    if (!a) throw ApiError.notFound("There is nothing to pay for this application.");
    due = (await balanceOf(user.id)).due;
    label = `Designation: ${a.name}`;
  }
  if (due <= 0) throw ApiError.badRequest("Nothing is left to pay.");

  const receipt = `team_${Date.now().toString(36)}`;
  const order = await createRazorpayOrder({
    amountInPaise: due * 100,
    receipt,
    notes: { app: PAYMENT_APP, purpose: TEAM_PURPOSE, user_id: user.id, appointment_id: appointmentId ?? "", change_id: changeId ?? "" },
  });
  await sql(
    `INSERT INTO payment_records (user_id, appointment_id, change_request_id, amount, method, source, status, gateway_order_id, note)
     VALUES ($1, $2, $3, $4, 'online_gateway', 'gateway', 'pending', $5, $6)`,
    [user.id, appointmentId ?? null, changeId ?? null, due, order.id, label],
  );
  return { keyId: env.razorpay.keyId, orderId: order.id, amount: due * 100, currency: "INR", label, prefill: { name: user.fullName, email: user.email, contact: user.mobile } };
}

/** The browser says it paid: check the signature and ask Razorpay, then count it and move things on. */
export async function verifyPayment(userId, { orderId, paymentId, signature }) {
  const [row] = await sql(`SELECT * FROM payment_records WHERE gateway_order_id = $1 AND user_id = $2`, [orderId, userId]);
  if (!row) throw ApiError.notFound("This payment was not found.");
  if (row.status === "verified") return { status: "verified" };
  if (!verifyPaymentSignature({ orderId, paymentId, signature })) throw ApiError.badRequest("This payment could not be confirmed.");
  const check = await confirmPayment({ orderId, paymentId, amountInPaise: row.amount * 100 });
  if (check.state === "unreachable") return { status: "pending" };
  if (check.state !== "captured") {
    const [failed] = await sql(`UPDATE payment_records SET status = 'failed', gateway_payment_id = $2 WHERE id = $1 AND status = 'pending' RETURNING id`, [row.id, paymentId]);
    if (failed)
      await NotificationModel.notify(userId, {
        kind: "warning",
        category: "payment",
        title: "Payment did not go through",
        message: `Your payment of ₹${row.amount.toLocaleString("en-IN")} for ${row.note ?? "your team fee"} was not completed. Nothing was charged; you can try again.`,
        link: CHANGE_LINK,
        dedupeKey: `team-payment-failed:${row.id}`,
        data: { type: "payment_failed" },
      }).catch(() => {});
    throw ApiError.badRequest("The payment did not go through. Nothing was charged; you can try again.");
  }
  const [done] = await sql(
    `UPDATE payment_records SET status = 'verified', gateway_payment_id = $2, received_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id`,
    [row.id, paymentId],
  );
  if (done) {
    await advancePaid(userId, "user");
    if (row.change_request_id) await advanceChange(row.change_request_id, "user");
    await rebuildAllocations(userId);
    await NotificationModel.notify(userId, {
      kind: "success",
      category: "payment",
      title: `Payment of ₹${row.amount.toLocaleString("en-IN")} received`,
      message: "Thank you. Jai Shri Shyam!",
      link: CHANGE_LINK,
      dedupeKey: `team-paid:${row.id}`,
    }).catch(() => {});
  }
  return { status: "verified" };
}

/* ───────── Refunds and discounts (the team) ───────── */

/** Gives money back on a team payment (an online one through Razorpay). The payment itself stays as it was. */
export async function refundRecord(id, { amount, reason }, adminId) {
  const [row] = await sql(`SELECT * FROM payment_records WHERE id = $1`, [id]);
  if (!row || !["verified", "refunded"].includes(row.status)) throw ApiError.notFound("This payment was not found.");
  const left = row.amount - row.refunded_amount;
  if (amount > left) throw ApiError.badRequest(`At most ₹${left.toLocaleString("en-IN")} can be refunded on this payment.`);
  if (row.source === "gateway" && row.gateway_payment_id) {
    await refundRazorpayPayment({ paymentId: row.gateway_payment_id, amountInPaise: amount * 100, notes: { app: PAYMENT_APP, purpose: TEAM_PURPOSE, reason }, receipt: `refund_${row.id.slice(0, 8)}` });
  }
  const [updated] = await sql(
    `UPDATE payment_records SET refunded_amount = refunded_amount + $2, refund_reason = $3, refunded_at = NOW(), refunded_by = $4,
            status = CASE WHEN refunded_amount + $2 >= amount THEN 'refunded' ELSE status END
      WHERE id = $1 RETURNING *`,
    [id, amount, reason, adminId],
  );
  await audit(adminId, "team.payment.refund", "payment_record", id, { amount, reason });
  await rebuildAllocations(row.user_id);
  await NotificationModel.notify(row.user_id, { kind: "info", category: "payment", title: `₹${amount.toLocaleString("en-IN")} refunded`, message: reason, link: CHANGE_LINK, dedupeKey: `team-refund:${id}:${updated.refunded_amount}` }).catch(() => {});
  return entity(updated);
}

/** Takes an amount off one application's or appointment's designation fee, with a reason. */
export async function setDiscount(appointmentId, { amount, reason }, adminId) {
  const [row] = await sql(
    `UPDATE team_appointments SET discount = $2, discount_reason = $3, history = history || $4::jsonb
      WHERE id = $1 AND $2 <= designation_fee RETURNING user_id`,
    [appointmentId, amount, reason, historyEntry("admin", "discount", { amount, reason })],
  );
  if (!row) throw ApiError.badRequest("The discount cannot be more than the designation fee.");
  await audit(adminId, "team.appointment.discount", "team_appointment", appointmentId, { amount, reason });
  await advancePaid(row.user_id, "admin");
  await rebuildAllocations(row.user_id);
  return { ok: true };
}

/* ───────── Statements ───────── */

/** A person's whole team account: payments (with refunds), what each paid for, what they owe or have spare, and their changes. */
export async function statementOf(userId, { forAdmin = false } = {}) {
  const balance = await balanceOf(userId);
  const joining = await sql(
    `SELECT id, COALESCE(net_amount_in_rupees, amount_in_rupees)::int AS amount, COALESCE(paid_at, created_at) AS at, receipt, source FROM registration_payments WHERE user_id = $1 AND status = 'paid' ORDER BY at`,
    [userId],
  );
  const records = await sql(`SELECT * FROM payment_records WHERE user_id = $1 ORDER BY received_at DESC`, [userId]);
  let allocations = await sql(`SELECT * FROM payment_allocations WHERE user_id = $1 ORDER BY created_at, label`, [userId]).catch(() => []);
  // never worked out yet (an older account): work it out now
  if (!allocations.length && (joining.length || records.length)) {
    await rebuildAllocations(userId);
    allocations = await sql(`SELECT * FROM payment_allocations WHERE user_id = $1 ORDER BY created_at, label`, [userId]).catch(() => []);
  }
  const changes = await listChanges({ userId });
  return {
    balance,
    payments: [
      ...joining.map((j) => ({ id: j.id, source: "joining", label: "Joining fee", amount: j.amount, refunded: 0, method: j.source === "manual" ? "recorded" : "online_gateway", status: "verified", at: j.at, reference: j.receipt })),
      ...records.map((r) => ({
        id: r.id,
        source: "team",
        label: r.note && r.source === "gateway" ? r.note : r.method === "complimentary" ? "Complimentary" : "Team payment",
        amount: r.amount,
        refunded: r.refunded_amount ?? 0,
        refundReason: r.refund_reason ?? null,
        method: r.method,
        status: r.status,
        at: r.received_at,
        reference: r.reference ?? null,
        manual: r.source === "manual",
        ...(forAdmin ? { proofUrl: r.proof_url ?? null, note: r.note ?? null } : {}),
      })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at)),
    allocations: allocations.map((a) => ({ paymentId: a.payment_id, source: a.payment_source, charge: a.charge, label: a.label, amount: a.amount })),
    changes: changes.map(({ mobile: _m, email: _e, ...c }) => (forAdmin ? { ...c, mobile: _m, email: _e } : c)),
    onlinePayment: onlinePaymentOpen(),
  };
}
