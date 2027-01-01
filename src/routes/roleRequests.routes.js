import { DEFAULT_SHOWCASE, SHOWCASE_LISTS, artistListing, carryHidden, showcaseInput, showcaseOf, snapshot, submissionSchema } from "../services/profileForms.js";
import { z } from "zod";
import { Router } from "express";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { validate, validateQuery } from "../middleware/validate.js";
import { NotificationModel } from "../models/notification.model.js";
import { listPublicProfiles } from "../models/profile.model.js";
import { CUSTOM_ARTISTS_SQL, hiddenArtists, setArtistListed } from "../services/artistDirectory.service.js";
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
  submission: r.submission,
  artistGroup: r.artist_group,
  assignedFormId: r.assigned_form_id,
  bookings: r.submission?.fields.flatMap((field, i) => field.type === "bookings" ? r.submission.answers[i] ?? [] : []),
  about: r.about ?? "",
  status: r.status,
  adminNote: r.admin_note ?? null,
  decidedAt: r.decided_at ?? null,
  createdAt: r.created_at,
  // the role's look, for the person's own profile
  ...(r.theme !== undefined ? { look: { icon: r.icon ?? "sparkles", theme: r.theme ?? "saffron", nameHi: r.name_hi ?? null, group: r.role_group ?? null, subtypes: r.subtypes ?? [], parts: { ...DEFAULT_SHOWCASE, ...(r.parts ?? {}) }, formActive: r.form_active ?? false } } : {}),
  ...(r.full_name !== undefined ? { fullName: r.full_name, email: r.email, phone: r.mobile } : {}),
});

// before migration 082 has run there is no table yet: nothing to show, and asking says so plainly
const missingTable = (error) => error?.code === "42P01";

/** The person's own requests. Mounted at /api/v1/me/role-requests. */
export const roleRequestsMeRouter = Router();

roleRequestsMeRouter.get("/forms", requireAuth, asyncHandler(async (req, res) => {
  const rows = await sql(`SELECT f.*, r.status FROM profile_forms f LEFT JOIN custom_role_requests r
    ON r.form_id=f.id AND r.user_id=$1 AND r.status IN ('approved','pending')
    WHERE f.active ORDER BY f.position, f.name`, [req.user.id]);
  sendSuccess(res, { data: rows });
}));

roleRequestsMeRouter.post("/forms/:id", requireAuth, validate(submissionSchema), asyncHandler(async (req, res) => {
  const [form] = await sql("SELECT * FROM profile_forms WHERE active AND id::text=$1", [req.params.id]);
  if (!form || !form.fields.length) throw ApiError.notFound("This form is unavailable.");
  const submission = snapshot(form, req.validated);
  try {
    const [row] = await sql(`WITH completed AS (
        UPDATE custom_role_requests r SET submission=$2::jsonb, form_id=f.id, role=f.name, assigned_form_id=NULL
        FROM profile_forms f WHERE r.user_id=$1 AND r.status='pending' AND r.assigned_form_id=f.id
        AND f.id=$3 AND f.active AND f.revision=$4 RETURNING r.*
      ), created AS (
      INSERT INTO custom_role_requests(user_id,role,form_id,submission)
      SELECT $1,name,id,$2::jsonb FROM profile_forms WHERE id=$3 AND active AND revision=$4
      AND NOT EXISTS (SELECT 1 FROM completed) AND NOT EXISTS (SELECT 1 FROM all_registrations WHERE user_id=$1 AND status='pending')
      RETURNING *) SELECT * FROM completed UNION ALL SELECT * FROM created`, [req.user.id, JSON.stringify(submission), form.id, form.revision]);
    if (!row) throw ApiError.conflict("Check for a pending registration or reopen the latest form.");
    sendSuccess(res, { status: 201, data: toRequest(row) });
  } catch (error) {
    if (error.code === "23505") throw ApiError.conflict("You already have a pending request or hold this role.");
    throw error;
  }
}));

roleRequestsMeRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    try {
      const rows = await sql(`SELECT r.*, f.icon, f.theme, f.name_hi, f.role_group, f.subtypes, f.showcase AS parts, f.active AS form_active
        FROM custom_role_requests r LEFT JOIN profile_forms f ON f.id = r.form_id
        WHERE r.user_id = $1 AND r.status <> 'cancelled' ORDER BY r.created_at DESC`, [req.user.id]).catch(async (error) => {
        // before migration 090: no look yet
        if (error.code !== "42703") throw error;
        return sql(`SELECT * FROM custom_role_requests WHERE user_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC`, [req.user.id]);
      });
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

/**
 * An approved person changes what their page shows (events, gallery, links …). The change waits for the team as a draft;
 * the page keeps showing what was approved until the team approves the change.
 */
roleRequestsMeRouter.put("/:id/showcase", requireAuth, validate(showcaseInput), asyncHandler(async (req, res) => {
  const [row] = await sql(`SELECT r.*, f.subtypes, f.showcase AS parts, f.name AS form_name FROM custom_role_requests r
    JOIN profile_forms f ON f.id = r.form_id AND f.active
    WHERE r.id::text = $1 AND r.user_id = $2 AND r.status = 'approved' AND r.submission IS NOT NULL`, [req.params.id, req.user.id]);
  if (!row) throw ApiError.notFound("Only an approved role's page can be changed.");
  const draft = { ...showcaseOf({ name: row.form_name, subtypes: row.subtypes, showcase: row.parts }, req.validated), sentAt: new Date().toISOString() };
  const [saved] = await sql(`UPDATE custom_role_requests SET submission = (submission - 'showcaseReview') || jsonb_build_object('showcaseDraft', $2::jsonb)
    WHERE id = $1 RETURNING *`, [row.id, JSON.stringify(draft)]);
  sendSuccess(res, { message: "Sent to the team. Your page changes once they approve it.", data: toRequest(saved) });
}));

/** They take back changes still waiting for the team. */
roleRequestsMeRouter.delete("/:id/showcase", requireAuth, asyncHandler(async (req, res) => {
  const [saved] = await sql(`UPDATE custom_role_requests SET submission = submission - 'showcaseDraft'
    WHERE id::text = $1 AND user_id = $2 AND submission ? 'showcaseDraft' RETURNING *`, [req.params.id, req.user.id]);
  if (!saved) throw ApiError.notFound("No changes waiting to take back.");
  sendSuccess(res, { message: "Changes taken back.", data: toRequest(saved) });
}));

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
        `SELECT r.*, f.artist_group, u.full_name, u.email, u.mobile FROM custom_role_requests r LEFT JOIN profile_forms f ON f.id=r.form_id JOIN users u ON u.id = r.user_id
          WHERE u.deleted_at IS NULL AND ($1 = 'all' OR r.status = $1 OR ($1 = 'pending' AND r.submission ? 'showcaseDraft'))
          ORDER BY (r.status='pending' OR r.submission ? 'showcaseDraft') DESC, r.created_at DESC`,
        [status],
      );
      sendSuccess(res, { data: rows.map(toRequest) });
    } catch (error) {
      if (missingTable(error)) return sendSuccess(res, { data: [] });
      throw error;
    }
  }),
);

adminRoleRequestsRouter.post("/:id/assign/:formId", asyncHandler(async (req,res) => {
  const [row] = await sql(`UPDATE custom_role_requests r SET assigned_form_id=f.id
    FROM profile_forms f WHERE r.id::text=$1 AND f.id::text=$2 AND f.active AND jsonb_array_length(f.fields)>0
    AND r.status='pending' AND r.form_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM custom_role_requests prior WHERE prior.user_id=r.user_id AND prior.form_id=f.id AND prior.status='approved')
    RETURNING r.*`, [req.params.id, req.params.formId]);
  if (!row) throw ApiError.conflict("Choose a published form for a pending request.");
  await NotificationModel.notify(row.user_id, {
    category: "system", kind: "info", title: "Your role form is ready",
    message: "Complete your application for " + row.role, link: "/profile#requests",
    dedupeKey: "role-ready:" + row.id + ":" + row.assigned_form_id,
  }).catch(() => {});
  sendSuccess(res, { data: toRequest(row) });
}));

/* Hides or shows one item of what a person sent (an event, a photo, a video, a song, an achievement, a link), before or
   after approval; the rest stays as it is. */
const hideSchema = z.object({
  part: z.enum([...SHOWCASE_LISTS, "socials"]),
  id: z.string().trim().min(1).max(60),
  hidden: z.boolean(),
}).strict();

adminRoleRequestsRouter.patch("/:id/showcase", validate(hideSchema), asyncHandler(async (req, res) => {
  const { part, id, hidden } = req.validated;
  const [row] = await sql(`SELECT * FROM custom_role_requests WHERE id::text = $1`, [req.params.id]);
  const showcase = row?.submission?.showcase;
  if (!showcase) throw ApiError.notFound("This request has nothing to show.");
  if (part === "socials") {
    if (!showcase.socials?.[id]) throw ApiError.notFound("No such link.");
    const set = new Set(showcase.hiddenSocials ?? []);
    if (hidden) set.add(id);
    else set.delete(id);
    showcase.hiddenSocials = [...set];
  } else {
    const item = (showcase[part] ?? []).find((x) => x.id === id);
    if (!item) throw ApiError.notFound("No such item.");
    item.hidden = hidden;
  }
  const [saved] = await sql(`UPDATE custom_role_requests SET submission = jsonb_set(submission, '{showcase}', $2::jsonb) WHERE id = $1 RETURNING *`, [row.id, JSON.stringify(showcase)]);
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'custom_role.showcase', 'custom_role_request', $2, $3::jsonb)`, [
    req.user.id, row.id, JSON.stringify({ part, id, hidden }),
  ]).catch(() => {});
  sendSuccess(res, { message: hidden ? "Hidden from the website." : "Shown on the website.", data: toRequest(saved) });
}));

const draftDecisionSchema = z.object({ action: z.enum(["approve", "decline"]), note: z.string().trim().max(500).optional() }).strict();

/** The team approves the changes a person made to their page (they go live) or declines them (the page stays as it was). */
adminRoleRequestsRouter.patch("/:id/showcase-draft", validate(draftDecisionSchema), asyncHandler(async (req, res) => {
  const { action, note } = req.validated;
  const [row] = await sql(`SELECT * FROM custom_role_requests WHERE id::text = $1 AND status = 'approved'`, [req.params.id]);
  const draft = row?.submission?.showcaseDraft;
  if (!draft) throw ApiError.notFound("No changes are waiting on this profile.");
  const review = { status: action === "approve" ? "approved" : "declined", note: note || null, at: new Date().toISOString() };
  const submission = { ...row.submission, showcaseReview: review };
  delete submission.showcaseDraft;
  if (action === "approve") submission.showcase = carryHidden(draft, row.submission.showcase);
  const [saved] = await sql(`UPDATE custom_role_requests SET submission = $2::jsonb WHERE id = $1 RETURNING *`, [row.id, JSON.stringify(submission)]);
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'custom_role_request', $3, $4::jsonb)`, [
    req.user.id, `custom_role.showcase_${action}`, row.id, JSON.stringify({ note: note || null }),
  ]).catch(() => {});
  await NotificationModel.notify(row.user_id, {
    kind: action === "approve" ? "success" : "warning",
    category: "system",
    title: action === "approve" ? "Your page changes are live" : "Your page changes were not approved",
    message: action === "approve" ? `The team approved the changes to your ${row.role} page.` : note || `The team could not approve the changes to your ${row.role} page this time.`,
    link: "/profile#artist-page",
    dedupeKey: `custom-role-showcase-${action}:${row.id}:${draft.sentAt ?? ""}`,
  }).catch(() => {});
  sendSuccess(res, { message: action === "approve" ? "Changes approved. Their page is updated." : "Changes declined.", data: toRequest(saved) });
}));

adminRoleRequestsRouter.patch(
  "/:id",
  validate(customRoleDecisionSchema),
  asyncHandler(async (req, res) => {
    const { action, note } = req.body;
    const [row] = await sql(
      `UPDATE custom_role_requests SET status = $2, admin_note = $3, decided_by = $4, decided_at = NOW()
        WHERE id = $1 AND status = 'pending' AND ($2='rejected' OR assigned_form_id IS NULL) RETURNING *`,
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

/**
 * The Artists page as the team manages it: everyone who can be on it (older registrations and Role Manager roles), each with
 * whether it shows now. GET /admin/verification/role-requests/directory
 */
adminRoleRequestsRouter.get("/directory", asyncHandler(async (_req, res) => {
  const kinds = ["artist", "dancer", "musician"];
  const [older, custom, hidden] = await Promise.all([
    Promise.all(kinds.map(async (kind) => (await listPublicProfiles(kind)).map((p) => ({
      id: p.id, kind, source: "registration", name: p.ownerName, role: p.primarySpecialty ?? kind,
      photo: p.profilePhoto ?? p.ownerPhoto ?? null, place: [p.city, p.state].filter(Boolean).join(", "), roleListed: true, addedAt: p.createdAt,
    })))).then((lists) => lists.flat()),
    sql(CUSTOM_ARTISTS_SQL).catch((error) => (["42P01", "42703"].includes(error.code) ? [] : Promise.reject(error))),
    hiddenArtists(),
  ]);
  const fromRoles = custom.map((row) => {
    const l = artistListing(row);
    return {
      id: row.id, kind: "artist", source: "role", userId: row.user_id, name: row.full_name, role: row.role,
      photo: l.showcase?.photo ?? l.profilePhoto ?? row.avatar_url ?? null, place: [l.city, l.state].filter(Boolean).join(", "),
      roleListed: row.role_listed, addedByTeam: Boolean(row.submission?.addedByTeam), addedAt: row.created_at,
    };
  });
  const all = [...fromRoles, ...older].map((a) => ({ ...a, listed: !hidden.has(a.id) }));
  all.sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)));
  sendSuccess(res, { data: all });
}));

/** Takes an artist off the Artists page, or puts them back. PUT /admin/verification/role-requests/directory/:id { listed } */
adminRoleRequestsRouter.put(
  "/directory/:id",
  validate(z.object({ listed: z.boolean() }).strict()),
  asyncHandler(async (req, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw ApiError.badRequest("Unknown artist.");
    const listed = await setArtistListed(req.params.id, req.validated.listed, req.user.id);
    sendSuccess(res, { message: listed ? "Shown on the Artists page." : "Taken off the Artists page.", data: { id: req.params.id, listed } });
  }),
);

/**
 * The team adds an artist: an existing account gets an approved artist role of the Role Manager, with the kinds and the line
 * under their name; they fill the rest of their page from My artist page. POST /admin/verification/role-requests/directory
 */
adminRoleRequestsRouter.post(
  "/directory",
  validate(z.object({
    userId: z.string().uuid(),
    formId: z.string().uuid(),
    kinds: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
    tagline: z.string().trim().max(120).optional(),
    // they said yes to their photos showing on the page
    shareMedia: z.boolean().default(false),
  }).strict()),
  asyncHandler(async (req, res) => {
    const { userId, formId, kinds, tagline, shareMedia } = req.validated;
    const [form] = await sql(`SELECT * FROM profile_forms WHERE id = $1 AND active AND artist_group`, [formId]);
    if (!form) throw ApiError.badRequest("Choose an active artist role.");
    const [person] = await sql(`SELECT id, full_name FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
    if (!person) throw ApiError.notFound("That account was not found.");
    const [already] = await sql(`SELECT id FROM custom_role_requests WHERE user_id = $1 AND form_id = $2 AND status IN ('approved','pending')`, [userId, formId]);
    if (already) throw ApiError.conflict(`${person.full_name} already has or has asked for this role.`);
    const submission = {
      revision: form.revision, fields: [], answers: [], shareMedia, addedByTeam: true,
      showcase: showcaseOf(form, { kinds, ...(tagline ? { tagline } : {}) }),
    };
    const [row] = await sql(
      `INSERT INTO custom_role_requests (user_id, role, form_id, submission, status, decided_by, decided_at)
       VALUES ($1, $2, $3, $4::jsonb, 'approved', $5, NOW()) RETURNING *`,
      [userId, form.name, formId, JSON.stringify(submission), req.user.id],
    );
    await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'artist.added', 'custom_role_request', $2, $3::jsonb)`, [
      req.user.id, row.id, JSON.stringify({ userId, formId, role: form.name }),
    ]).catch(() => {});
    await NotificationModel.notify(userId, {
      kind: "success",
      category: "system",
      title: `You are listed as ${form.name}`,
      message: "The Shyam Jagat team added you to the Artists page. Add your photos, events and links from My artist page.",
      link: "/profile#artist-page",
    }).catch(() => {});
    sendSuccess(res, { status: 201, message: `${person.full_name} is now on the Artists page.`, data: toRequest(row) });
  }),
);
