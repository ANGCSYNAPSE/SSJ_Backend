import { formSchema } from "../services/profileForms.js";
import { Router } from "express";
import { z } from "zod";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { validate } from "../middleware/validate.js";
import { PERMISSIONS, PERMISSION_KEYS, accessOf } from "../middleware/permissions.js";
import { rowToEntity } from "../db/sqlRepository.js";

/**
 * @openapi
 * /api/v1/admin/roles:
 *   get:
 *     tags: [Admin roles]
 *     summary: Admin roles, every permission, the admins and their roles, and what the signed-in admin may do (admin)
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     tags: [Admin roles]
 *     summary: Add a role (full admins only)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/roles/{id}:
 *   patch:
 *     tags: [Admin roles]
 *     summary: Change a role's name or permissions (full admins only)
 *     security: [{ bearerAuth: [] }]
 *   delete:
 *     tags: [Admin roles]
 *     summary: Delete a role nobody holds (full admins only)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/roles/admins/{userId}:
 *   put:
 *     tags: [Admin roles]
 *     summary: Give an admin a role, or none to make them a full admin (full admins only; one full admin always remains)
 *     security: [{ bearerAuth: [] }]
 */

const NEEDS_UPDATE = "The database needs its update first: run `npm run migrate` on the backend.";
const missingSchema = (error) => error?.code === "42703" || error?.code === "42P01";
const guarded = (fn) =>
  asyncHandler(async (req, res, next) =>
    fn(req, res, next).catch((error) => {
      if (missingSchema(error)) throw ApiError.serviceUnavailable(NEEDS_UPDATE);
      if (error?.code === "23505") throw ApiError.conflict("Another role already has this name.");
      throw error;
    }),
  );
const uuid = z.string().uuid();
const needId = (value) => {
  if (!uuid.safeParse(value).success) throw ApiError.notFound("Not found.");
  return value;
};
const audit = (actorId, action, entityId, detail) =>
  sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'admin_role', $3, $4::jsonb)`, [actorId, action, entityId, JSON.stringify(detail)]).catch(() => undefined);

const roleSchema = z
  .object({
    name: z.string().trim().min(2, "Name the role.").max(80),
    description: z.string().trim().max(300).nullable().optional(),
    permissions: z.array(z.enum(PERMISSION_KEYS)).min(1, "Choose at least one permission.").max(PERMISSION_KEYS.length),
  })
  .strict();
const assignSchema = z.object({ roleId: uuid.nullable() }).strict();

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 34) || "role";

export const adminRolesRouter = Router();

adminRolesRouter.get("/profile-forms", asyncHandler(async (_req, res) => {
  const rows = await sql("SELECT * FROM profile_forms ORDER BY position, name");
  sendSuccess(res, { data: rows });
}));

adminRolesRouter.post("/profile-forms", validate(formSchema), asyncHandler(async (req, res) => {
  const { id, revision, name, description, position, active, fields } = req.validated;
  if ((!id || fields.length) && !fields.some(f => f.type !== "section")) throw ApiError.badRequest("Add a question first.");
  const params = [name, description, position, active, JSON.stringify(fields), req.validated.artist_group];
  try {
    const [row] = id
      ? await sql(`UPDATE profile_forms SET name=$1, description=$2, position=$3, active=$4, fields=$5, artist_group=$6, revision=revision+1
          WHERE id=$7 AND revision=$8 AND (category IS NOT NULL OR jsonb_array_length($5::jsonb)>0) RETURNING *`, [...params,id,revision])
      : await sql("INSERT INTO profile_forms(name,description,position,active,fields,artist_group) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", params);
    if (!row) throw ApiError.conflict("Check the questions or reload the latest form before saving.");
    await audit(req.user.id, "profile_form.save", row.id, { name, revision: row.revision });
    sendSuccess(res, { data: row });
  } catch (error) {
    if (error.code === "23505") throw ApiError.conflict("That role name is already in use.");
    throw error;
  }
}));

adminRolesRouter.get(
  "/",
  guarded(async (req, res) => {
    const me = req.adminAccess ?? (await accessOf(req.user.id));
    const [accountRoles, roles, admins] = await Promise.all([
      // the roles an account can have (devotee, admin), and how many people have each; none before migration 080
      sql(
        `SELECT r.key, r.name, r.name_hi, r.description, r.is_default, (SELECT COUNT(*)::int FROM users u WHERE u.role = r.key AND u.deleted_at IS NULL) AS people
           FROM roles r ORDER BY r.sort_order, r.name`,
      ).catch((error) => {
        if (missingSchema(error) || error?.code === "42883") return [];
        throw error;
      }),
      sql(`SELECT r.*, (SELECT COUNT(*)::int FROM users u WHERE u.admin_role_id = r.id AND u.deleted_at IS NULL) AS holders FROM admin_roles r ORDER BY r.name`).catch((error) => {
        if (missingSchema(error)) return [];
        throw error;
      }),
      sql(
        `SELECT u.id, u.full_name, u.email, u.mobile, u.admin_role_id FROM users u WHERE u.role = 'admin' AND u.deleted_at IS NULL ORDER BY u.full_name`,
      ).catch(async (error) => {
        if (!missingSchema(error)) throw error;
        return sql(`SELECT id, full_name, email, mobile, NULL::uuid AS admin_role_id FROM users WHERE role = 'admin' AND deleted_at IS NULL ORDER BY full_name`);
      }),
    ]);
    sendSuccess(res, { data: { accountRoles: accountRoles.map(rowToEntity), roles: roles.map(rowToEntity), admins: admins.map(rowToEntity), permissions: PERMISSIONS, me } });
  }),
);

adminRolesRouter.post(
  "/",
  validate(roleSchema),
  guarded(async (req, res) => {
    const input = req.validated;
    let key = slug(input.name);
    const taken = new Set((await sql(`SELECT key FROM admin_roles WHERE key LIKE $1`, [`${key}%`])).map((r) => r.key));
    for (let n = 2; taken.has(key); n += 1) key = `${slug(input.name)}_${n}`;
    const [row] = await sql(`INSERT INTO admin_roles (key, name, description, permissions, created_by) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING *`, [
      key,
      input.name,
      input.description ?? null,
      JSON.stringify([...new Set(input.permissions)]),
      req.user.id,
    ]);
    await audit(req.user.id, "admin_role.create", row.id, { name: row.name, permissions: row.permissions });
    sendSuccess(res, { status: 201, message: "Role added.", data: rowToEntity(row) });
  }),
);

adminRolesRouter.patch(
  "/:id",
  validate(roleSchema.partial()),
  guarded(async (req, res) => {
    const id = needId(req.params.id);
    const input = req.validated;
    const [row] = await sql(
      `UPDATE admin_roles SET name = COALESCE($2, name), description = CASE WHEN $3::boolean THEN $4 ELSE description END, permissions = COALESCE($5::jsonb, permissions)
        WHERE id = $1 RETURNING *`,
      [id, input.name ?? null, input.description !== undefined, input.description ?? null, input.permissions ? JSON.stringify([...new Set(input.permissions)]) : null],
    );
    if (!row) throw ApiError.notFound("Role not found.");
    await audit(req.user.id, "admin_role.update", id, { name: row.name, permissions: row.permissions });
    sendSuccess(res, { message: "Saved.", data: rowToEntity(row) });
  }),
);

adminRolesRouter.delete(
  "/:id",
  guarded(async (req, res) => {
    const id = needId(req.params.id);
    const [held] = await sql(`SELECT COUNT(*)::int AS n FROM users WHERE admin_role_id = $1`, [id]);
    if (held.n > 0) throw ApiError.badRequest(`${held.n} admin${held.n === 1 ? " holds" : "s hold"} this role. Give them another role first.`);
    const [row] = await sql(`DELETE FROM admin_roles WHERE id = $1 RETURNING name`, [id]);
    if (!row) throw ApiError.notFound("Role not found.");
    await audit(req.user.id, "admin_role.delete", id, { name: row.name });
    sendSuccess(res, { message: "Role deleted." });
  }),
);

adminRolesRouter.put(
  "/admins/:userId",
  validate(assignSchema),
  guarded(async (req, res) => {
    const userId = needId(req.params.userId);
    const { roleId } = req.validated;
    const [user] = await sql(`SELECT id, full_name, role, admin_role_id FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
    if (!user || user.role !== "admin") throw ApiError.notFound("No admin has this id.");
    if (roleId) {
      const [role] = await sql(`SELECT id FROM admin_roles WHERE id = $1`, [roleId]);
      if (!role) throw ApiError.badRequest("That role does not exist.");
      // the last full admin cannot be limited: someone must always be able to manage roles
      if (!user.admin_role_id) {
        const [{ n }] = await sql(`SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND admin_role_id IS NULL AND deleted_at IS NULL AND is_blocked = FALSE AND id <> $1`, [userId]);
        if (n === 0) throw ApiError.badRequest("This is the only full admin. Make someone else a full admin first.");
      }
    }
    await sql(`UPDATE users SET admin_role_id = $2 WHERE id = $1`, [userId, roleId]);
    await audit(req.user.id, "admin_role.assign", roleId, { userId, name: user.full_name, from: user.admin_role_id, to: roleId });
    sendSuccess(res, { message: roleId ? "Role given." : "Now a full admin." });
  }),
);
