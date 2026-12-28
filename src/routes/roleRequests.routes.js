import { Router } from "express";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { validate, validateQuery } from "../middleware/validate.js";
import { NotificationModel } from "../models/notification.model.js";
import { customRoleDecisionSchema, customRoleListQuerySchema, customRoleSchema } from "../validators/roleRequest.validator.js";

/**
 * @openapi
 * /api/v1/me/role-requests:
 *   get:
 *     tags: [Profile]
 *     summary: The signed-in person's requests for a role that is not in the list
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Requests, newest first }
 *   post:
 *     tags: [Profile]
 *     summary: Ask for a role that is not in the list (one waits at a time)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Sent to the team }
 * /api/v1/me/role-requests/{id}:
 *   delete:
 *     tags: [Profile]
 *     summary: Take back a request that is still waiting
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Taken back }
 * /api/v1/admin/verification/role-requests:
 *   get:
 *     tags: [Verification]
 *     summary: Requests for roles not in the list (admin)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Requests }
 * /api/v1/admin/verification/role-requests/{id}:
 *   patch:
 *     tags: [Verification]
 *     summary: Approve or decline one, with an optional note the person sees (admin)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Decided }
 */

const toRequest = (r) => ({
  id: r.id,
  userId: r.user_id,
  role: r.role,
  about: r.about ?? "",
  status: r.status,
  adminNote: r.admin_note ?? null,
  decidedAt: r.decided_at ?? null,
  createdAt: r.created_at,
  ...(r.full_name !== undefined ? { fullName: r.full_name, email: r.email, phone: r.mobile } : {}),
});

// before migration 082 has run there is no table yet: nothing to show, and asking says so plainly
const missingTable = (error) => error?.code === "42P01";

/** The person's own requests. Mounted at /api/v1/me/role-requests. */
export const roleRequestsMeRouter = Router();

roleRequestsMeRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    try {
      const rows = await sql(`SELECT * FROM custom_role_requests WHERE user_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 20`, [req.user.id]);
      sendSuccess(res, { data: rows.map(toRequest) });
    } catch (error) {
      if (missingTable(error)) return sendSuccess(res, { data: [] });
      throw error;
    }
  }),
);

roleRequestsMeRouter.post(
  "/",
  requireAuth,
  validate(customRoleSchema),
  asyncHandler(async (req, res) => {
    const { role, about } = req.body;
    // one request at a time: a role form or a custom role already waiting for the team
    const [waiting] = await sql(`SELECT 1 FROM all_registrations WHERE user_id = $1 AND status = 'pending' LIMIT 1`, [req.user.id]);
    if (waiting) throw ApiError.badRequest("You already have a request waiting for the team. You can ask for another once it is decided.");
    try {
      const [row] = await sql(`INSERT INTO custom_role_requests (user_id, role, about) VALUES ($1, $2, $3) RETURNING *`, [req.user.id, role, about || null]);
      await NotificationModel.notify(req.user.id, {
        kind: "info",
        category: "system",
        title: "Your request was sent",
        message: `The team will look at your request to be listed as ${role} within 24–48 hours.`,
        link: "/profile#requests",
        dedupeKey: `custom-role-sent:${row.id}`,
      }).catch(() => {});
      sendSuccess(res, { status: 201, message: "Sent to the team.", data: toRequest(row) });
    } catch (error) {
      if (missingTable(error)) throw ApiError.badRequest("Custom roles are not open yet. Please try again later.");
      if (error?.code === "23505") throw ApiError.badRequest("You already have a request waiting for the team. You can ask for another once it is decided.");
      throw error;
    }
  }),
);

roleRequestsMeRouter.delete(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const [row] = await sql(`UPDATE custom_role_requests SET status = 'cancelled' WHERE id = $1 AND user_id = $2 AND status = 'pending' RETURNING *`, [req.params.id, req.user.id]);
    if (!row) throw ApiError.notFound("No waiting request to take back.");
    sendSuccess(res, { message: "Request taken back.", data: toRequest(row) });
  }),
);

/** The team's side. Mounted at /api/v1/admin/verification/role-requests (needs registrations.review). */
export const adminRoleRequestsRouter = Router();

adminRoleRequestsRouter.get(
  "/",
  validateQuery(customRoleListQuerySchema),
  asyncHandler(async (req, res) => {
    const status = req.validatedQuery?.status ?? req.query.status ?? "pending";
    try {
      const rows = await sql(
        `SELECT r.*, u.full_name, u.email, u.mobile FROM custom_role_requests r JOIN users u ON u.id = r.user_id
          WHERE u.deleted_at IS NULL AND ($1 = 'all' OR r.status = $1) ORDER BY r.created_at DESC LIMIT 200`,
        [status],
      );
      sendSuccess(res, { data: rows.map(toRequest) });
    } catch (error) {
      if (missingTable(error)) return sendSuccess(res, { data: [] });
      throw error;
    }
  }),
);

adminRoleRequestsRouter.patch(
  "/:id",
  validate(customRoleDecisionSchema),
  asyncHandler(async (req, res) => {
    const { action, note } = req.body;
    const [row] = await sql(
      `UPDATE custom_role_requests SET status = $2, admin_note = $3, decided_by = $4, decided_at = NOW()
        WHERE id = $1 AND status = 'pending' RETURNING *`,
      [req.params.id, action === "approve" ? "approved" : "rejected", note || null, req.user.id],
    );
    if (!row) throw ApiError.badRequest("Only a waiting request can be decided.");
    await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'custom_role_request', $3, $4::jsonb)`, [
      req.user.id,
      `custom_role.${action}`,
      row.id,
      JSON.stringify({ role: row.role, user: row.user_id, note: note || null }),
    ]).catch(() => {});
    await NotificationModel.notify(row.user_id, {
      kind: action === "approve" ? "success" : "warning",
      category: "system",
      title: action === "approve" ? `You are now listed as ${row.role}` : "Your role request was declined",
      message: action === "approve" ? "The team approved your request. Jai Shri Shyam!" : note || `The team could not approve ${row.role} this time.`,
      link: "/profile#requests",
      dedupeKey: `custom-role-${action}:${row.id}`,
    }).catch(() => {});
    sendSuccess(res, { message: action === "approve" ? "Approved." : "Declined.", data: toRequest(row) });
  }),
);
