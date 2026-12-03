import { Router } from "express";
import { z } from "zod";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { attachUserIfPresent, requireAdmin, requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { EventModel, EventVolunteerModel } from "../models/event.model.js";
import { NotificationModel } from "../models/notification.model.js";
import {
  bulkRegistrationsSchema,
  createEventSchema,
  createEventVolunteerSchema,
  issueCertificatesSchema,
  joinEventSchema,
  moderateReviewSchema,
  reviewRegistrationSchema,
  reviewSchema,
  revokeCertificateSchema,
  updateEventSchema,
} from "../validators/events.validator.js";
import {
  LIVE,
  NEEDS_UPDATE,
  addReview,
  announce,
  announceDue,
  audit,
  cancel,
  decide,
  eventsOf,
  findEvent,
  issueCertificates,
  join,
  missingSchema,
  myRegistration,
  publicEvent,
  publishedReviews,
  registrationState,
  registrationsOf,
  revokeCertificate,
  toEvent,
} from "../services/events.service.js";

/**
 * @openapi
 * /api/v1/events:
 *   get:
 *     tags: [Events]
 *     summary: Published events (upcoming, live and past), each with its phase
 * /api/v1/events/{idOrSlug}:
 *   get:
 *     tags: [Events]
 *     summary: One event, whether it can be joined, its published reviews, and (signed in) your registration
 * /api/v1/events/{idOrSlug}/join:
 *   post:
 *     tags: [Events]
 *     summary: "Join an event as attendee, volunteer or artist. Body: { role, note?, performanceType? }"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/events/{idOrSlug}/cancel:
 *   post:
 *     tags: [Events]
 *     summary: Cancel your registration (kept in your history as cancelled)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/events/{idOrSlug}/reviews:
 *   post:
 *     tags: [Events]
 *     summary: "Review an event you took part in, after it ends. Body: { rating 1-5, body?, images? }. Shown once the team publishes it."
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/events:
 *   get:
 *     tags: [Events]
 *     summary: The events you joined (only those), with your status, attendance, certificate and review
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/certificates:
 *   get:
 *     tags: [Certificates]
 *     summary: Your certificates
 *     security: [{ bearerAuth: [] }]
 * /api/v1/certificates/verify/{number}:
 *   get:
 *     tags: [Certificates]
 *     summary: Check a certificate number (whose it is, what for, and whether it is still valid)
 * /api/v1/admin/events:
 *   get:
 *     tags: [Events]
 *     summary: Every event with its phase and registration counts (admin)
 *     security: [{ bearerAuth: [] }]
 *   post:
 *     tags: [Events]
 *     summary: Create an event (admin). Publishing tells its audience, once.
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/events/{id}/registrations:
 *   get:
 *     tags: [Events]
 *     summary: Everyone who joined, with contact, place, skills or art (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/events/{id}/registrations/{registrationId}:
 *   patch:
 *     tags: [Events]
 *     summary: "Approve, reject, cancel, mark attendance or note (admin). Body: { status?, attendance?, adminNote? }"
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/events/{id}/certificates:
 *   post:
 *     tags: [Certificates]
 *     summary: Issue certificates to everyone who meets the event's certificate rule (or to those listed) (admin)
 *     security: [{ bearerAuth: [] }]
 */

/** The new columns hold lists. */
const JSON_COLUMNS = ["focusKeywords", "gallery", "customFields", "audience", "audienceUsers", "audienceTeam"];
const LEGACY = ["title", "description", "image", "location", "venueAddress", "startDate", "endDate", "type", "registrationLimit", "organizerName", "contactNumber", "slug", "metaTitle", "metaDescription", "focusKeywords", "isIndexed", "isPublished"];
const pick = (object, keys) => Object.fromEntries(Object.entries(object).filter(([k]) => keys.includes(k)));

/** The status and the old published flag always agree. */
function withStatus(input, current) {
  const out = { ...input };
  if (out.isPublished !== undefined && out.status === undefined) out.status = out.isPublished ? "published" : current?.status === "cancelled" ? "cancelled" : "draft";
  if (out.status !== undefined) out.isPublished = out.status === "published";
  if (out.status === "cancelled" && current?.status !== "cancelled") out.cancelledAt = new Date().toISOString();
  if (out.status && out.status !== "cancelled") out.cancelledAt = null;
  return out;
}

/** Saves the new fields, or (before the database update) only the old ones, so the admin keeps working. */
async function save(work, legacy) {
  try {
    return await work();
  } catch (error) {
    if (!missingSchema(error) || !legacy) throw error;
    return legacy();
  }
}

/* ───────── Public ───────── */

const publicRouter = Router();

publicRouter.get(
  "/",
  attachUserIfPresent,
  asyncHandler(async (_req, res) => {
    void announceDue();
    try {
      const rows = await sql(`SELECT e.* FROM events e WHERE ${LIVE} ORDER BY e.start_date`);
      return sendSuccess(res, { data: rows.map(toEvent).map(publicEvent) });
    } catch (error) {
      if (!missingSchema(error)) throw error;
      const rows = await sql(`SELECT e.* FROM events e WHERE e.is_published = TRUE ORDER BY e.start_date`);
      return sendSuccess(res, { data: rows.map(toEvent) });
    }
  }),
);

publicRouter.get(
  "/:idOrSlug",
  attachUserIfPresent,
  asyncHandler(async (req, res) => {
    const event = await findEvent(req.params.idOrSlug);
    // a cancelled event keeps its page, so those who joined can see why
    const visible = event && (["upcoming", "live", "ended"].includes(event.phase) || (event.phase === "cancelled" && Boolean(event.announcedAt)));
    if (!visible) throw ApiError.notFound("Event not found.");
    let taken = 0;
    try {
      [{ taken }] = await sql(`SELECT COUNT(*)::int AS taken FROM event_registrations WHERE event_id = $1 AND role = 'attendee' AND status IN ('pending', 'approved')`, [event.id]);
    } catch (error) {
      if (!missingSchema(error)) throw error;
    }
    const state = registrationState(event, taken);
    sendSuccess(res, {
      data: {
        event: publicEvent(event),
        registration: { ...state, seatsLeft: event.registrationLimit ? Math.max(0, event.registrationLimit - taken) : null },
        reviews: await publishedReviews(event.id),
        mine: req.user ? await myRegistration(event.id, req.user.id) : null,
      },
    });
  }),
);

const failing = (work) =>
  work().catch((error) => {
    if (missingSchema(error)) throw ApiError.serviceUnavailable("Joining events opens very soon. Please try again later.");
    throw error;
  });

publicRouter.post(
  "/:idOrSlug/join",
  requireAuth,
  validate(joinEventSchema),
  asyncHandler(async (req, res) => {
    const { registration } = await failing(() => join(req.params.idOrSlug, req.user.id, req.validated));
    sendSuccess(res, { status: 201, message: registration.status === "approved" ? "You are registered." : "Registration received.", data: registration });
  }),
);

publicRouter.post(
  "/:idOrSlug/cancel",
  requireAuth,
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Your registration is cancelled.", data: await failing(() => cancel(req.params.idOrSlug, req.user.id)) });
  }),
);

publicRouter.post(
  "/:idOrSlug/reviews",
  requireAuth,
  validate(reviewSchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { status: 201, message: "Thank you. Your review will appear once the team has seen it.", data: await failing(() => addReview(req.params.idOrSlug, req.user.id, req.validated)) });
  }),
);

/* ───────── A person's own ───────── */

export const myEventsRouter = Router();
myEventsRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    try {
      sendSuccess(res, { data: await eventsOf(req.user.id) });
    } catch (error) {
      if (!missingSchema(error)) throw error;
      sendSuccess(res, { data: [] });
    }
  }),
);

/* ───────── Admin (mounted under /admin/events, behind the admin guard) ───────── */

export const eventsRouter = Router();
eventsRouter.reads = publicRouter;

const uuid = z.string().uuid();
const needId = (value, what = "Event") => {
  if (!uuid.safeParse(value).success) throw ApiError.notFound(`${what} not found.`);
  return value;
};

eventsRouter.get(
  "/",
  ...requireAdmin,
  asyncHandler(async (_req, res) => {
    void announceDue();
    try {
      const rows = await sql(
        `SELECT e.*,
                COALESCE((SELECT jsonb_object_agg(k, n) FROM (
                   SELECT r.role || ':' || r.status AS k, COUNT(*)::int AS n FROM event_registrations r WHERE r.event_id = e.id GROUP BY 1) c), '{}') AS counts,
                (SELECT COUNT(*)::int FROM event_reviews rv WHERE rv.event_id = e.id AND rv.status = 'pending') AS reviews_waiting
           FROM events e ORDER BY e.start_date DESC`,
      );
      sendSuccess(res, { data: rows.map(toEvent) });
    } catch (error) {
      if (!missingSchema(error)) throw error;
      sendSuccess(res, { data: (await EventModel.list()).map((e) => ({ ...e, phase: e.isPublished ? (new Date(e.startDate) > new Date() ? "upcoming" : "ended") : "draft" })) });
    }
  }),
);

// lists that are not one event's: declared before "/:id"
eventsRouter.get(
  "/reviews/all",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const rows = await sql(
      `SELECT rv.*, u.full_name, u.email, e.title AS event_title FROM event_reviews rv JOIN users u ON u.id = rv.user_id JOIN events e ON e.id = rv.event_id
        ${status ? "WHERE rv.status = $1" : ""} ORDER BY rv.created_at DESC LIMIT 1000`,
      status ? [status] : [],
    ).catch((error) => {
      if (missingSchema(error)) return [];
      throw error;
    });
    sendSuccess(res, { data: rows.map((r) => ({ ...toEvent(r), phase: undefined })) });
  }),
);

eventsRouter.post(
  "/certificates/:certificateId/revoke",
  ...requireAdmin,
  validate(revokeCertificateSchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Certificate revoked.", data: await revokeCertificate(needId(req.params.certificateId, "Certificate"), req.validated.reason, req.user.id) });
  }),
);

eventsRouter.get(
  "/:id",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const event = await findEvent(needId(req.params.id));
    if (!event) throw ApiError.notFound("Event not found.");
    sendSuccess(res, { data: event });
  }),
);

eventsRouter.post(
  "/",
  ...requireAdmin,
  validate(createEventSchema),
  asyncHandler(async (req, res) => {
    const input = withStatus(req.validated);
    const created = await save(
      () => EventModel.create(input),
      () => EventModel.create(pick(input, LEGACY)),
    );
    await audit(req.user.id, "event.create", "event", created.id, { title: created.title, status: input.status });
    if (input.status === "published") await announce(created.id);
    sendSuccess(res, { status: 201, message: "Created.", data: toEvent(await sql(`SELECT * FROM events WHERE id = $1`, [created.id]).then((r) => r[0])) });
  }),
);

eventsRouter.patch(
  "/:id",
  ...requireAdmin,
  validate(updateEventSchema),
  asyncHandler(async (req, res) => {
    const current = await findEvent(needId(req.params.id));
    if (!current) throw ApiError.notFound("Event not found.");
    const input = withStatus(req.validated, current);
    const updated = await save(
      () => EventModel.update(current.id, input),
      () => EventModel.update(current.id, pick(input, LEGACY)),
    );
    await audit(req.user.id, "event.update", "event", current.id, { fields: Object.keys(req.validated) });
    // published now (or later, when its time comes): its audience is told once
    if (input.status === "published") await announce(current.id);
    // cancelled: everyone who joined is told
    if (input.status === "cancelled" && current.status !== "cancelled") await tellCancelled(current, input.cancelReason);
    sendSuccess(res, { message: "Updated.", data: toEvent(await sql(`SELECT * FROM events WHERE id = $1`, [updated.id]).then((r) => r[0])) });
  }),
);

async function tellCancelled(event, reason) {
  const rows = await sql(`SELECT user_id FROM event_registrations WHERE event_id = $1 AND status IN ('pending', 'approved')`, [event.id]).catch(() => []);
  if (!rows.length) return;
  await NotificationModel.createMany({
    userIds: rows.map((r) => r.user_id),
    kind: "warning",
    category: "event",
    title: `Event cancelled: ${event.title}`,
    message: reason ? `This event has been cancelled. ${reason}` : "This event has been cancelled. We are sorry for any trouble.",
    link: `/events/${event.slug || event.id}`,
    dedupeKey: `event-cancelled:${event.id}`,
  });
}

for (const [action, status] of [
  ["publish", "published"],
  ["unpublish", "draft"],
]) {
  eventsRouter.patch(
    `/:id/${action}`,
    ...requireAdmin,
    asyncHandler(async (req, res) => {
      const current = await findEvent(needId(req.params.id));
      if (!current) throw ApiError.notFound("Event not found.");
      const input = withStatus({ status }, current);
      await save(
        () => EventModel.update(current.id, input),
        () => EventModel.update(current.id, { isPublished: status === "published" }),
      );
      if (status === "published") await announce(current.id);
      await audit(req.user.id, `event.${action}`, "event", current.id);
      sendSuccess(res, { message: "Updated.", data: await findEvent(current.id) });
    }),
  );
}

/* An event with registrations is cancelled, never deleted: their history stays. */
eventsRouter.delete(
  "/:id",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const id = needId(req.params.id);
    const [{ n }] = await sql(`SELECT COUNT(*)::int AS n FROM event_registrations WHERE event_id = $1`, [id]).catch(() => [{ n: 0 }]);
    if (n > 0) throw ApiError.conflict("People have joined this event, so it cannot be deleted. Cancel it instead: their history is kept.");
    if (!(await EventModel.remove(id))) throw ApiError.notFound("Event not found.");
    // its invitations and reminders would lead to a page that is gone
    await NotificationModel.removeForEvent(id).catch((error) => console.error("[events] could not remove notifications:", error.message));
    await audit(req.user.id, "event.delete", "event", id);
    res.status(204).send();
  }),
);

/* Tell the audience now (only those not told yet). */
eventsRouter.post(
  "/:id/announce",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const event = await findEvent(needId(req.params.id));
    if (!event) throw ApiError.notFound("Event not found.");
    if (!["upcoming", "live"].includes(event.phase)) throw ApiError.badRequest("Only a published event that has not ended can be announced.");
    // the dedupe key keeps anyone already told from being told again
    await sql(`UPDATE events SET announced_at = NULL WHERE id = $1`, [event.id]);
    const sent = await announce(event.id);
    sendSuccess(res, { message: sent ? `Sent to ${sent} people.` : "Everyone in this audience has already been told.", data: { sent } });
  }),
);

eventsRouter.get(
  "/:id/registrations",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    try {
      sendSuccess(res, { data: await registrationsOf(needId(req.params.id)) });
    } catch (error) {
      if (!missingSchema(error)) throw error;
      sendSuccess(res, { data: [] });
    }
  }),
);

eventsRouter.patch(
  "/:id/registrations/:registrationId",
  ...requireAdmin,
  validate(reviewRegistrationSchema),
  asyncHandler(async (req, res) => {
    const [row] = await decide(needId(req.params.id), [needId(req.params.registrationId, "Registration")], req.validated, req.user.id);
    if (!row) throw ApiError.notFound("Registration not found.");
    sendSuccess(res, { message: "Saved.", data: row });
  }),
);

eventsRouter.post(
  "/:id/registrations/bulk",
  ...requireAdmin,
  validate(bulkRegistrationsSchema),
  asyncHandler(async (req, res) => {
    const { ids, ...change } = req.validated;
    const rows = await decide(needId(req.params.id), ids, change, req.user.id);
    sendSuccess(res, { message: `${rows.length} updated.`, data: rows });
  }),
);

eventsRouter.get(
  "/:id/reviews",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const rows = await sql(
      `SELECT rv.*, u.full_name, u.email FROM event_reviews rv JOIN users u ON u.id = rv.user_id WHERE rv.event_id = $1 ORDER BY rv.created_at DESC`,
      [needId(req.params.id)],
    ).catch((error) => {
      if (missingSchema(error)) return [];
      throw error;
    });
    sendSuccess(res, { data: rows.map((r) => ({ ...toEvent(r), phase: undefined })) });
  }),
);

eventsRouter.patch(
  "/:id/reviews/:reviewId",
  ...requireAdmin,
  validate(moderateReviewSchema),
  asyncHandler(async (req, res) => {
    const [row] = await sql(`UPDATE event_reviews SET status = $3 WHERE event_id = $1 AND id = $2 RETURNING *`, [needId(req.params.id), needId(req.params.reviewId, "Review"), req.validated.status]);
    if (!row) throw ApiError.notFound("Review not found.");
    await audit(req.user.id, "event_review.moderate", "event_review", row.id, { status: req.validated.status });
    sendSuccess(res, { message: "Saved.", data: toEvent(row) });
  }),
);

eventsRouter.get(
  "/:id/certificates",
  ...requireAdmin,
  asyncHandler(async (req, res) => {
    const rows = await sql(
      `SELECT c.*, u.full_name, u.email FROM certificates c JOIN users u ON u.id = c.user_id WHERE c.event_id = $1 ORDER BY c.issued_at DESC`,
      [needId(req.params.id)],
    ).catch((error) => {
      if (missingSchema(error)) return [];
      throw error;
    });
    sendSuccess(res, { data: rows.map((r) => ({ ...toEvent(r), phase: undefined })) });
  }),
);

eventsRouter.post(
  "/:id/certificates",
  ...requireAdmin,
  validate(issueCertificatesSchema),
  asyncHandler(async (req, res) => {
    const result = await issueCertificates(needId(req.params.id), req.user.id, req.validated.registrationIds).catch((error) => {
      if (missingSchema(error)) throw ApiError.serviceUnavailable(NEEDS_UPDATE);
      throw error;
    });
    sendSuccess(res, { message: result.issued ? `${result.issued} certificates issued.` : "No new certificates: everyone eligible already has one.", data: result });
  }),
);

/* ───────── The older anonymous volunteer form (kept for its existing sign-ups) ───────── */

export const eventVolunteersRouter = Router({ mergeParams: true });
export const adminEventVolunteersRouter = Router({ mergeParams: true });

eventVolunteersRouter.post(
  "/",
  validate(createEventVolunteerSchema),
  asyncHandler(async (req, res) => {
    const event = await EventModel.findById(req.params.eventId);
    if (!event) throw ApiError.notFound("Event not found");
    const created = await EventVolunteerModel.create({ ...req.validated, eventId: event.id });
    sendSuccess(res, { status: 201, message: "Signed up.", data: created });
  }),
);

adminEventVolunteersRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    sendSuccess(res, { data: await EventVolunteerModel.list("event_id = $1", [req.params.eventId]) });
  }),
);

adminEventVolunteersRouter.delete(
  "/:volunteerId",
  asyncHandler(async (req, res) => {
    if (!(await EventVolunteerModel.remove(req.params.volunteerId))) throw ApiError.notFound();
    res.status(204).send();
  }),
);
