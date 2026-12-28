import { Router } from "express";
import { sql } from "../config/database.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { waitingRequests } from "../services/verification.service.js";
import { AWAITING_REVIEW, LIVE_REGISTRATIONS } from "../models/profile.model.js";

/** What happened on the website lately, for the admin's bell. Mounted at /api/v1/admin/activity (admin only). */
export const adminActivityRouter = Router();

/**
 * @openapi
 * /api/v1/admin/activity:
 *   get:
 *     tags: [Notifications]
 *     summary: Recent happenings and what needs the admin's attention (admin)
 *     description: "Returns { attention: { registrations, unverified, messages }, items: [{ id, kind, title, detail, link, at }] }, newest first. Built from live data; the admin app remembers what it has already shown."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Activity }
 */
adminActivityRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    const [attention] = await sql(
      `SELECT (SELECT COUNT(*)::int FROM ${LIVE_REGISTRATIONS} WHERE ${AWAITING_REVIEW}) AS registrations,
              (SELECT COUNT(*)::int FROM contact_submissions WHERE is_handled = FALSE) AS messages`,
    );
    // "unverified" (the name kept for the admin app) is now what waits on the Verification page: accounts need no check
    attention.unverified = await waitingRequests();

    // A first payment lands within minutes of the signup it created; only later payments are news of their own.
    const rows = await sql(
      `SELECT * FROM (
         (SELECT 'signup' AS kind, u.id::text AS id, u.full_name AS who, NULL::text AS detail, NULL::numeric AS amount, u.created_at AS at
            FROM users u WHERE u.deleted_at IS NULL AND u.role <> 'admin' ORDER BY u.created_at DESC LIMIT 10)
         UNION ALL
         (SELECT 'registration', id::text, display_name, type::text, NULL::numeric, created_at
            FROM ${LIVE_REGISTRATIONS} WHERE ${AWAITING_REVIEW} ORDER BY created_at DESC LIMIT 10)
         UNION ALL
         (SELECT 'payment', p.id::text, u.full_name, NULL::text, p.amount_in_rupees, p.paid_at
            FROM registration_payments p JOIN users u ON u.id = p.user_id
           WHERE p.status = 'paid' AND p.paid_at > u.created_at + INTERVAL '15 minutes'
           ORDER BY p.paid_at DESC LIMIT 10)
         UNION ALL
         (SELECT 'donation', d.id::text, CASE WHEN d.anonymous THEN 'Anonymous' ELSE d.donor_name END, d.cause::text, d.amount_in_rupees, d.created_at
            FROM donations d WHERE d.status = 'paid' ORDER BY d.created_at DESC LIMIT 10)
         UNION ALL
         (SELECT 'message', c.id::text, c.name, c.subject::text, NULL::numeric, c.created_at
            FROM contact_submissions c WHERE c.is_handled = FALSE ORDER BY c.created_at DESC LIMIT 10)
       ) feed
       ORDER BY at DESC LIMIT 30`,
    );

    // People joining or leaving an event (kept apart: the table only exists after migration 058)
    const joins = await sql(
      `SELECT CASE WHEN r.status = 'cancelled' THEN 'event_cancel' ELSE 'event_join' END AS kind, r.id::text AS id, u.full_name AS who,
              e.title AS detail, NULL::numeric AS amount, COALESCE(r.cancelled_at, r.created_at) AS at, r.role AS role, e.id::text AS event_id
         FROM event_registrations r JOIN users u ON u.id = r.user_id JOIN events e ON e.id = r.event_id
        ORDER BY COALESCE(r.cancelled_at, r.created_at) DESC LIMIT 10`,
    ).catch(() => []);
    rows.push(...joins);
    // member upgrade requests waiting for the team: new ones, and old ones paid first (the table only exists after migration 068)
    const upgrades = await sql(
      `SELECT 'upgrade' AS kind, m.id::text AS id, u.full_name AS who, m.level_name AS detail, m.payable AS amount, COALESCE(m.paid_at, m.created_at) AS at,
              m.status AS role, m.area AS event_id
         FROM member_upgrades m JOIN users u ON u.id = m.user_id
        WHERE m.status IN ('requested', 'pending_approval') ORDER BY COALESCE(m.paid_at, m.created_at) DESC LIMIT 10`,
    ).catch(() => []);
    rows.push(...upgrades);
    rows.sort((a, b) => new Date(b.at) - new Date(a.at));
    rows.splice(30);

    const describe = (row) => {
      switch (row.kind) {
        case "event_join":
          return { title: `${row.who} joined ${row.detail}`, detail: row.role === "attendee" ? "To attend" : `As ${row.role}`, link: `/events/${row.event_id}/manage` };
        case "event_cancel":
          return { title: `${row.who} cancelled`, detail: row.detail, link: `/events/${row.event_id}/manage` };
        case "upgrade":
          return {
            title: `${row.who} wants to be a ${row.detail}`,
            // for an upgrade, role is its status and event_id its place
            detail: row.role === "requested" ? `${row.event_id ? `${row.event_id} · ` : ""}new request: approve it and set the fee` : `Paid ₹${Number(row.amount).toLocaleString("en-IN")} · waiting for approval`,
            link: "/upgrades",
          };
        case "signup":
          return { title: `${row.who} joined`, detail: "New devotee", link: "/verification" };
        case "registration":
          return { title: `New ${row.detail} registration`, detail: `${row.who} is waiting for review`, link: "/registrations" };
        case "payment":
          return { title: `₹${Number(row.amount).toLocaleString("en-IN")} fee received`, detail: `From ${row.who}`, link: "/payments" };
        case "donation":
          return { title: `₹${Number(row.amount).toLocaleString("en-IN")} donation`, detail: `${row.who} · ${row.detail}`, link: "/donations" };
        default:
          return { title: `Message from ${row.who}`, detail: row.detail || "Contact form", link: "/contact-inquiries" };
      }
    };

    sendSuccess(res, {
      data: {
        attention,
        items: rows.map((row) => ({ id: `${row.kind}:${row.id}`, kind: row.kind, ...describe(row), at: row.at })),
      },
    });
  }),
);
