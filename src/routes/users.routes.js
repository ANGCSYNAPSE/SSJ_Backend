import { Router } from "express";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAdmin } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { UserModel } from "../models/user.model.js";
import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { sql } from "../config/database.js";
import { ROLES } from "../config/roles.js";
import { AuthService } from "../services/auth.service.js";
import { standingOf, standingOfOne } from "../services/standing.service.js";
import { setVerified } from "../services/verification.service.js";
import { RefreshTokens } from "../models/refreshToken.model.js";
import { forgetAccount } from "../middleware/accountStatus.js";
import { mainAccountIdNow, membershipIdOf, welcomeToNetwork } from "../services/referrals.service.js";
import { pendingMembershipEmails, sendPendingMembershipEmails, tellEveryoneMembershipId } from "../services/membershipEmails.service.js";
import { bulkDeleteSchema, changeRoleSchema, createUserSchema, updateUserSchema } from "../validators/users.validator.js";

/**
 * @openapi
 * /api/v1/admin/users:
 *   get:
 *     tags: [Users]
 *     summary: List all users (admin)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: List of users
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data: { type: array, items: { $ref: '#/components/schemas/User' } }
 * /api/v1/admin/users/{id}/block:
 *   patch:
 *     tags: [Users]
 *     summary: Block a user (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Blocked }
 *       404: { description: Not found }
 * /api/v1/admin/users/{id}/unblock:
 *   patch:
 *     tags: [Users]
 *     summary: Unblock a user (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Unblocked }
 *       404: { description: Not found }
 * /api/v1/admin/users/{id}/role:
 *   patch:
 *     tags: [Users]
 *     summary: Change a user's role (admin)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [role]
 *             properties:
 *               role: { type: string, enum: [devotee, admin] }
 *     responses:
 *       200: { description: Role updated }
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       404: { description: Not found }
 */
/**
 * Admin-only user management: list, block/unblock, change role.
 * Mounted at /api/v1/admin/users.
 */
export const adminUsersRouter = Router();

/**
 * An admin's account belongs to the full admins: only they may edit, block, delete or reset it, or make someone an admin
 * (or an admin a devotee). Otherwise an admin limited to "manage users" could make themselves a full admin through another
 * account, or take over a full admin's by changing its email.
 */
async function fullAdminForAdmins(req, ids) {
  if (req.adminAccess?.superAdmin) return;
  const admins = await sql(`SELECT id FROM users WHERE id = ANY($1::uuid[]) AND role = $2`, [ids, ROLES.ADMIN]);
  if (admins.length) throw ApiError.forbidden("Only a full admin can change an admin's account.");
}

adminUsersRouter.get(
  "/",
  ...requireAdmin,
  asyncHandler(async (_req, res) => {
    const [users, mainId] = await Promise.all([UserModel.list(), mainAccountIdNow()]);
    // whether each is a Devotee yet (the registration fee is paid), and their tags: posts, art and the like
    const standing = await standingOf(users.map((u) => u.id));
    sendSuccess(res, {
      data: users.map(({ memberNo, cardCode, ...u }) => ({
        ...u,
        membershipId: membershipIdOf({ id: u.id, member_no: memberNo, card_code: cardCode, created_at: u.createdAt }, mainId),
        ...standing.get(u.id),
      })),
    });
  }),
);

adminUsersRouter.post(
  "/",
  ...requireAdmin,
  validate(createUserSchema),
  asyncHandler(async (req, res) => {
    const { fullName, email, mobile, password, role, location, avatarUrl, status } = req.validated;

    const [byEmail, byMobile] = await Promise.all([UserModel.findByEmail(email), UserModel.findByMobile(mobile)]);
    const conflicts = [];
    if (byEmail) conflicts.push({ field: "email", message: "An account with this email already exists." });
    if (byMobile) conflicts.push({ field: "mobile", message: "An account with this mobile number already exists." });
    if (conflicts.length > 0) throw ApiError.conflict("This account already exists.", conflicts);

    const passwordHash = await bcrypt.hash(password, env.bcryptRounds);
    const user = await UserModel.create({
      fullName,
      email,
      mobile,
      passwordHash,
      role,
      location,
      avatarUrl,
      isVerified: status !== "pending",
      isBlocked: status === "suspended",
    });
    // an account the admin adds is under the main account like everyone else
    await welcomeToNetwork(user.id);
    sendSuccess(res, { status: 201, message: "User created.", data: user });
  }),
);

/** The deleted accounts (moved to deleted_users), newest first: ?q= searches name, email, mobile or member number. */
adminUsersRouter.get(
  "/deleted",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? "").slice(0, 80);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    sendSuccess(res, { data: await UserModel.listDeleted({ q, limit, offset }) });
  }),
);

/** The deleted people who held a post in a team, with their posts: ?q= also searches the post and the place. */
adminUsersRouter.get(
  "/deleted-designated",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? "").slice(0, 80);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    sendSuccess(res, { data: await UserModel.listDeletedDesignated({ q, limit, offset }) });
  }),
);

/** Emails still owed to members whose membership ID was renumbered: how many, and sending the next few. */
adminUsersRouter.get(
  "/membership-id-emails",
  ...requireAdmin,
  asyncHandler(async (_req, res) => sendSuccess(res, { data: await pendingMembershipEmails() })),
);

// everyone with a membership ID: a notification now, and an email each for "Send emails" (nobody twice)
adminUsersRouter.post(
  "/membership-id-emails/tell-everyone",
  ...requireAdmin,
  asyncHandler(async (req, res) => sendSuccess(res, { data: await tellEveryoneMembershipId(req.user.id) })),
);

adminUsersRouter.post(
  "/membership-id-emails/send",
  ...requireAdmin,
  asyncHandler(async (req, res) => sendSuccess(res, { data: await sendPendingMembershipEmails(req.user.id) })),
);

adminUsersRouter.get(
  "/:id",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(req.params.id);
    if (!user) throw ApiError.notFound();
    sendSuccess(res, { data: { ...user, ...(await standingOfOne(user.id)) } });
  }),
);

adminUsersRouter.patch(
  "/:id",
  ...requireAdmin,
  validate(updateUserSchema),
  asyncHandler(async (req, res) => {
    const { status, ...fields } = req.validated;
    const existing = await UserModel.findById(req.params.id);
    if (!existing) throw ApiError.notFound();
    await fullAdminForAdmins(req, [existing.id]);
    const changesRole = fields.role !== undefined && fields.role !== existing.role;
    if (changesRole && !req.adminAccess?.superAdmin) throw ApiError.forbidden("Only a full admin can change a role.");

    const conflicts = [];
    if (fields.email && fields.email !== existing.email && (await UserModel.findByEmail(fields.email))) {
      conflicts.push({ field: "email", message: "An account with this email already exists." });
    }
    if (fields.mobile && fields.mobile !== existing.mobile && (await UserModel.findByMobile(fields.mobile))) {
      conflicts.push({ field: "mobile", message: "An account with this mobile number already exists." });
    }
    if (conflicts.length > 0) throw ApiError.conflict("This account already exists.", conflicts);

    const patch = { ...fields };
    if (status) {
      patch.isBlocked = status === "suspended";
    }
    // Admins can't lock themselves out or demote themselves by accident.
    if (req.params.id === req.user.id && (patch.isBlocked || (patch.role && patch.role !== ROLES.ADMIN))) {
      throw ApiError.badRequest("You can't suspend or demote your own account.");
    }

    const updated = await UserModel.update(req.params.id, patch);
    if (patch.isBlocked) await signOutEverywhere([req.params.id]);
    else forgetAccount(req.params.id);
    // Verification goes through one place so the person is told and the date is recorded.
    if (status) await setVerified([req.params.id], status !== "pending", req.user.id);
    sendSuccess(res, { message: "Updated.", data: updated });
  }),
);

adminUsersRouter.delete(
  "/:id",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    if (req.params.id === req.user.id) {
      throw ApiError.badRequest("You can't delete your own account.");
    }
    await fullAdminForAdmins(req, [req.params.id]);
    const removed = await UserModel.softDelete(req.params.id, req.user.id);
    if (!removed) throw ApiError.notFound();
    await signOutEverywhere([req.params.id]);
    res.status(204).send();
  }),
);

/**
 * Deletes several accounts at once (the "Delete selected" action). The admin's own account is skipped.
 * Each removed person is signed out everywhere straight away.
 */
adminUsersRouter.post(
  "/bulk-delete",
  ...requireAdmin,
  validate(bulkDeleteSchema),
  asyncHandler(async (req, res) => {
    const ids = [...new Set(req.validated.ids)];
    await fullAdminForAdmins(req, ids);
    const removed = await UserModel.softDeleteMany(ids, req.user.id);
    await signOutEverywhere(removed);
    const skippedSelf = ids.includes(req.user.id);
    sendSuccess(res, {
      message: `${removed.length} account${removed.length === 1 ? "" : "s"} deleted.${skippedSelf ? " Your own account was kept." : ""}`,
      data: { deleted: removed, skippedSelf },
    });
  }),
);

/** Ends every session of these accounts: their saved sign-ins stop working and the next call is refused. */
async function signOutEverywhere(ids) {
  for (const id of ids) {
    forgetAccount(id);
    await RefreshTokens.revokeAllForUser(id);
  }
}

adminUsersRouter.post(
  "/:id/reset-password-link",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await UserModel.findById(req.params.id);
    if (!user) throw ApiError.notFound();
    await fullAdminForAdmins(req, [user.id]);
    await AuthService.requestPasswordReset(user.email);
    sendSuccess(res, { message: `Reset link sent to ${user.email}.` });
  }),
);

adminUsersRouter.patch(
  "/:id/block",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    await fullAdminForAdmins(req, [req.params.id]);
    const updated = await UserModel.setBlocked(req.params.id, true);
    if (!updated) throw ApiError.notFound();
    await signOutEverywhere([req.params.id]);
    sendSuccess(res, { message: "Blocked.", data: updated });
  }),
);

adminUsersRouter.patch(
  "/:id/unblock",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    await fullAdminForAdmins(req, [req.params.id]);
    const updated = await UserModel.setBlocked(req.params.id, false);
    if (!updated) throw ApiError.notFound();
    forgetAccount(req.params.id);
    sendSuccess(res, { message: "Unblocked.", data: updated });
  }),
);

adminUsersRouter.patch(
  "/:id/role",
  ...requireAdmin,
  validate(changeRoleSchema),
  asyncHandler(async (req, res) => {
    // only full admins reach this (middleware/permissions.js); none of them can shut themselves out by accident
    if (req.params.id === req.user.id) throw ApiError.badRequest("You can't change your own role.");
    const updated = await UserModel.setRole(req.params.id, req.validated.role);
    if (!updated) throw ApiError.notFound();
    forgetAccount(req.params.id);
    sendSuccess(res, { message: "Role updated.", data: updated });
  }),
);
