import { Router } from "express";
import { sql } from "../config/database.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAdmin } from "../middleware/auth.js";
import { getActivityFeed, getDashboardStats, getDonationTrends, getMoneyDays, getSignupDays } from "../services/dashboard.service.js";
import { AWAITING_REVIEW, LIVE_REGISTRATIONS } from "../models/profile.model.js";
import { waitingCount } from "../services/upgrades.service.js";
import { waitingRequests } from "../services/verification.service.js";

/**
 * @openapi
 * /api/v1/admin/dashboard/stats:
 *   get:
 *     tags: [Dashboard]
 *     summary: Aggregated admin dashboard metrics (admin)
 *     description: >
 *       One call for every stat card on the admin dashboard, plus the last
 *       12 months of paid-donation totals and a merged recent-activity feed.
 *       Every number is a live query — nothing here is mocked.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Dashboard metrics }
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
/**
 * @openapi
 * /api/v1/admin/dashboard/pending:
 *   get:
 *     tags: [Dashboard]
 *     summary: How many things are waiting for an admin, section by section (admin)
 *     description: >
 *       The numbers behind the badges on the admin menu. Each is a live count of what still needs an approval, a rejection or a
 *       reply: complete registrations awaiting review (in total and for temples, artists, dharamshalas and organisations; unfinished
 *       profiles are waiting on their owner and are not counted), pending volunteers,
 *       members not yet verified, contact messages not yet handled, and photographs or videos shared for the galleries and waiting to be approved. A section with nothing waiting is 0.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Counts of items waiting for an admin }
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
/** Mounted at /api/v1/admin/dashboard. */
export const dashboardRouter = Router();

dashboardRouter.get(
  "/pending",
  ...requireAdmin,
  asyncHandler(async (_req, res) => {
    const [[reg], [volunteers], [verification], [contact], [gallery]] = await Promise.all([
      sql(`SELECT COUNT(*)::int AS registrations,
                  COUNT(*) FILTER (WHERE type = 'temple')::int AS temples,
                  COUNT(*) FILTER (WHERE type IN ('artist', 'dancer', 'musician'))::int AS artists,
                  COUNT(*) FILTER (WHERE type = 'dharamshala')::int AS dharamshalas,
                  COUNT(*) FILTER (WHERE type = 'mandal')::int AS organisations
             FROM ${LIVE_REGISTRATIONS} WHERE ${AWAITING_REVIEW}`),
      sql(`SELECT COUNT(*)::int AS n FROM volunteers v JOIN users u ON u.id = v.user_id AND u.deleted_at IS NULL
            WHERE v.status = 'pending'`),
      // the Verification page: role forms and custom roles waiting (Join Team is counted on Membership upgrades)
      waitingRequests().then((n) => [{ n }]),
      sql(`SELECT COUNT(*)::int AS n FROM contact_submissions WHERE NOT is_handled`),
      sql(`SELECT COUNT(*)::int AS n FROM gallery_items WHERE status = 'pending'`),
    ]);
    const upgrades = await waitingCount();
    sendSuccess(res, {
      data: {
        registrations: reg.registrations ?? 0,
        temples: reg.temples ?? 0,
        artists: reg.artists ?? 0,
        dharamshalas: reg.dharamshalas ?? 0,
        organisations: reg.organisations ?? 0,
        volunteers: volunteers.n ?? 0,
        verification: verification.n ?? 0,
        contactInquiries: contact.n ?? 0,
        gallery: gallery.n ?? 0,
        upgrades,
      },
    });
  }),
);

dashboardRouter.get(
  "/stats",
  ...requireAdmin,
  asyncHandler(async (_req, res) => {
    const [stats, donationTrends, activity, moneyDays, signupDays] = await Promise.all([
      getDashboardStats(),
      getDonationTrends(),
      getActivityFeed(),
      getMoneyDays(),
      getSignupDays(),
    ]);

    sendSuccess(res, { data: { stats, donationTrends, activity, moneyDays, signupDays } });
  }),
);

/**
 * @openapi
 * /api/v1/admin/dashboard/platform:
 *   get:
 *     tags: [Admin Dashboard]
 *     summary: The platform's numbers (members, teams, events, what waits for approval or payment, points, recent actions)
 *     security: [{ bearerAuth: [] }]
 */
dashboardRouter.get(
  "/platform",
  ...requireAdmin,
  asyncHandler(async (_req, res) => {
    // each number from its own records; a part whose tables do not exist yet (before its migration) is null
    const missing = (error) => error?.code === "42703" || error?.code === "42P01";
    const one = (text) =>
      sql(text)
        .then((rows) => rows[0] ?? null)
        .catch((error) => {
          if (missing(error)) return null;
          throw error;
        });
    const many = (text) =>
      sql(text).catch((error) => {
        if (missing(error)) return null;
        throw error;
      });

    const [people, teams, events, waiting, changes, points, seva, certificates, recent] = await Promise.all([
      one(`SELECT (SELECT COUNT(*)::int FROM users WHERE deleted_at IS NULL AND role <> 'admin') AS users,
                  (SELECT COUNT(DISTINCT user_id)::int FROM registration_payments WHERE status = 'paid' AND net_amount_in_rupees > 0 AND paid_at > NOW() - INTERVAL '1 year') AS active_memberships,
                  (SELECT COUNT(*)::int FROM volunteers WHERE status = 'approved') AS volunteers,
                  (SELECT COUNT(DISTINCT user_id)::int FROM all_registrations WHERE status = 'approved' AND type::text IN ('artist', 'dancer', 'musician')) AS artists`),
      many(`SELECT b.team, COUNT(DISTINCT a.user_id)::int AS members FROM team_appointments a JOIN org_bodies b ON b.id = a.body_id WHERE a.status = 'approved' GROUP BY b.team`),
      one(`SELECT COUNT(*) FILTER (WHERE status = 'published' AND start_date <= NOW() AND COALESCE(end_date, start_date + INTERVAL '1 day') >= NOW())::int AS live,
                  COUNT(*) FILTER (WHERE status = 'published' AND start_date > NOW())::int AS upcoming,
                  COUNT(*) FILTER (WHERE status = 'published' AND COALESCE(end_date, start_date + INTERVAL '1 day') < NOW())::int AS ended,
                  (SELECT COUNT(*)::int FROM event_registrations r JOIN events e ON e.id = r.event_id WHERE r.status = 'pending' AND COALESCE(e.end_date, e.start_date) >= NOW()) AS registrations_waiting
             FROM events`),
      one(`SELECT COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS team_approvals,
                  COUNT(*) FILTER (WHERE status = 'pending_payment')::int AS team_payments,
                  COALESCE(SUM(amount_due) FILTER (WHERE status = 'pending_payment'), 0)::int AS team_payments_due
             FROM team_appointments`),
      one(`SELECT COUNT(*) FILTER (WHERE status IN ('offered', 'awaiting_payment', 'awaiting_approval'))::int AS open,
                  COUNT(*) FILTER (WHERE status = 'awaiting_payment')::int AS awaiting_payment
             FROM designation_change_requests`),
      one(`SELECT ROUND(COALESCE(SUM(l.points), 0), 3)::float8 AS total FROM referral_ledger l
            WHERE l.status = 'credited' AND (l.kind <> 'referral' OR NOT EXISTS (SELECT 1 FROM users n WHERE n.id = l.related_user_id AND n.deleted_at IS NOT NULL))`),
      one(`SELECT COUNT(*) FILTER (WHERE status IN ('joined', 'reported'))::int AS waiting, COUNT(*) FILTER (WHERE status = 'verified')::int AS verified FROM seva_participations`),
      one(`SELECT COUNT(*) FILTER (WHERE status = 'issued')::int AS issued, COUNT(*) FILTER (WHERE status = 'pending')::int AS pending FROM certificates`),
      many(`SELECT l.action, l.entity, l.created_at, u.full_name AS actor FROM audit_logs l LEFT JOIN users u ON u.id = l.actor_id ORDER BY l.created_at DESC LIMIT 10`),
    ]);
    const team = (key) => (teams ? (teams.find((t) => t.team === key)?.members ?? 0) : null);
    sendSuccess(res, {
      data: {
        users: people?.users ?? null,
        activeMemberships: people?.active_memberships ?? null,
        volunteers: people?.volunteers ?? null,
        artists: people?.artists ?? null,
        teams: { management: team("management"), national: team("national"), international: team("international") },
        events: events ? { live: events.live, upcoming: events.upcoming, ended: events.ended, registrationsWaiting: events.registrations_waiting } : null,
        waiting: {
          teamApprovals: waiting?.team_approvals ?? null,
          teamPayments: waiting?.team_payments ?? null,
          teamPaymentsDue: waiting?.team_payments_due ?? null,
          changesOpen: changes?.open ?? null,
          changesAwaitingPayment: changes?.awaiting_payment ?? null,
          sevaToVerify: seva?.waiting ?? null,
          certificatesToApprove: certificates?.pending ?? null,
        },
        referralPoints: points?.total ?? null,
        sevaVerified: seva?.verified ?? null,
        certificatesIssued: certificates?.issued ?? null,
        recent: (recent ?? []).map((r) => ({ action: r.action, entity: r.entity, at: r.created_at, actor: r.actor })),
      },
    });
  }),
);
