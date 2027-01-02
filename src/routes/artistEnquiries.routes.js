import { Router } from "express";
import { z } from "zod";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { attachUserIfPresent, requireAuth } from "../middleware/auth.js";
import { contactLimiter } from "../middleware/rateLimiter.js";
import { validate } from "../middleware/validate.js";
import { NotificationModel } from "../models/notification.model.js";
import { clientOf } from "../utils/client.js";

/**
 * Booking enquiries: what a visitor sends with an artist's Book form. Every form asks their name, phone, the event's
 * date and place; an artist adds up to four questions of their own (bookingForm on their registration). The enquiry goes
 * to the artist (on their profile, with a notification) and is seen by the team in the admin.
 */
export const artistEnquiriesRouter = Router();
export const myArtistEnquiriesRouter = Router();
export const adminArtistEnquiriesRouter = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const missingTable = (error) => ["42P01", "42703"].includes(error?.code);

/** The artist a page belongs to: their account, their name and the questions they added to their form. */
export async function artistFor(id) {
  if (!UUID.test(id)) return null;
  const [row] = await sql(
    `SELECT p.id, p.user_id, u.full_name, p.booking_form FROM (
        SELECT id, user_id, status::text AS status, booking_form FROM artists
        UNION ALL SELECT id, user_id, status::text, booking_form FROM dancers
        UNION ALL SELECT id, user_id, status::text, booking_form FROM musicians
        UNION ALL SELECT id, user_id, status::text, '[]'::jsonb FROM custom_role_requests
      ) p JOIN users u ON u.id = p.user_id
     WHERE p.id = $1 AND p.status = 'approved' AND u.deleted_at IS NULL LIMIT 1`,
    [id],
  ).catch((error) => {
    if (missingTable(error)) throw ApiError.badRequest("Booking is not switched on yet.");
    throw error;
  });
  return row ?? null;
}

/** Their answers, kept only for the questions their form asks, each with its question beside it. */
export function answersFor(questions, given) {
  const list = Array.isArray(questions) ? questions : [];
  return list.map((q, i) => {
    const value = String(given?.[i] ?? "").trim().slice(0, 600);
    if (q.required && !value) throw ApiError.badRequest(`Please answer “${q.label}”.`);
    if (value && q.type === "number" && !/^\d[\d,.]*$/.test(value)) throw ApiError.badRequest(`“${q.label}” must be a number.`);
    if (value && q.type === "choice" && Array.isArray(q.options) && q.options.length && !q.options.includes(value))
      throw ApiError.badRequest(`Choose an answer for “${q.label}”.`);
    return { question: q.label, answer: value };
  }).filter((a) => a.answer);
}

const enquirySchema = z.object({
  name: z.string().trim().min(2, "Write your name.").max(100),
  phone: z.string().trim().regex(/^[+\d][\d\s-]{6,18}$/, "Enter a phone number."),
  email: z.union([z.string().trim().email("Enter a valid email.").max(200), z.literal("")]).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the event date."),
  place: z.string().trim().min(2, "Write the city or venue.").max(200),
  answers: z.array(z.string().max(600)).max(4).default([]),
}).strict();

const toEnquiry = (r) => ({
  id: r.id,
  artistId: r.artist_id,
  artistName: r.artist_name,
  ownerName: r.owner_name ?? undefined,
  ownerEmail: r.owner_email ?? undefined,
  name: r.name,
  phone: r.phone,
  email: r.email,
  date: r.event_date instanceof Date ? r.event_date.toISOString().slice(0, 10) : String(r.event_date).slice(0, 10),
  place: r.place,
  answers: r.answers ?? [],
  status: r.status,
  signedIn: Boolean(r.from_user_id),
  createdAt: r.created_at,
});

/**
 * @openapi
 * /api/v1/artist-enquiries/{id}:
 *   post:
 *     tags: [Registrations]
 *     summary: Send a booking enquiry with an artist's Book form (no sign-in needed)
 */
artistEnquiriesRouter.post(
  "/:id",
  contactLimiter,
  attachUserIfPresent,
  validate(enquirySchema),
  asyncHandler(async (req, res) => {
    const artist = await artistFor(req.params.id);
    if (!artist) throw ApiError.notFound("This artist was not found.");
    const input = req.validated;
    const today = new Date().toISOString().slice(0, 10);
    if (input.date < today) throw ApiError.badRequest("Choose a date from today on.");
    if (artist.user_id === req.user?.id) throw ApiError.badRequest("This is your own page.");
    const answers = answersFor(artist.booking_form, input.answers);
    const [row] = await sql(
      `INSERT INTO artist_enquiries (artist_id, artist_name, owner_id, from_user_id, name, phone, email, event_date, place, answers, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11) RETURNING *`,
      [artist.id, artist.full_name, artist.user_id, req.user?.id ?? null, input.name, input.phone, input.email || null, input.date, input.place, JSON.stringify(answers), clientOf(req).ip],
    );
    const day = new Date(`${input.date}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    await NotificationModel.notify(artist.user_id, {
      kind: "info",
      category: "registration",
      title: "New booking enquiry",
      message: `${input.name} wants to book you for ${day} in ${input.place}. Open it to see their details.`,
      link: "/profile#enquiries",
      dedupeKey: `artist-enquiry:${row.id}`,
    });
    sendSuccess(res, { status: 201, data: { id: row.id } });
  }),
);

/**
 * @openapi
 * /api/v1/me/artist-enquiries:
 *   get:
 *     tags: [Registrations]
 *     summary: The booking enquiries sent to the signed-in artist, newest first
 *     security: [{ bearerAuth: [] }]
 */
myArtistEnquiriesRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await sql(`SELECT * FROM artist_enquiries WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 200`, [req.user.id]).catch((error) =>
      missingTable(error) ? [] : Promise.reject(error),
    );
    sendSuccess(res, { data: rows.map(toEnquiry) });
  }),
);

const statusSchema = z.object({ status: z.enum(["new", "seen", "done"]) }).strict();

/** Marks one of their enquiries as seen or done (or new again). */
myArtistEnquiriesRouter.patch(
  "/:id",
  requireAuth,
  validate(statusSchema),
  asyncHandler(async (req, res) => {
    if (!UUID.test(req.params.id)) throw ApiError.notFound("This enquiry was not found.");
    const [row] = await sql(`UPDATE artist_enquiries SET status = $3 WHERE id = $1 AND owner_id = $2 RETURNING *`, [req.params.id, req.user.id, req.validated.status]);
    if (!row) throw ApiError.notFound("This enquiry was not found.");
    sendSuccess(res, { data: toEnquiry(row) });
  }),
);

/**
 * @openapi
 * /api/v1/admin/artist-enquiries:
 *   get:
 *     tags: [Admin]
 *     summary: Every booking enquiry, newest first (who asked whom, when and where)
 *     security: [{ bearerAuth: [] }]
 */
adminArtistEnquiriesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const status = statusSchema.shape.status.safeParse(req.query.status);
    const rows = await sql(
      `SELECT e.*, u.full_name AS owner_name, u.email AS owner_email FROM artist_enquiries e JOIN users u ON u.id = e.owner_id
       WHERE ($1::text IS NULL OR e.status = $1) ORDER BY e.created_at DESC LIMIT 500`,
      [status.success ? status.data : null],
    ).catch((error) => (missingTable(error) ? [] : Promise.reject(error)));
    sendSuccess(res, { data: rows.map(toEnquiry) });
  }),
);

adminArtistEnquiriesRouter.patch(
  "/:id",
  validate(statusSchema),
  asyncHandler(async (req, res) => {
    if (!UUID.test(req.params.id)) throw ApiError.notFound("This enquiry was not found.");
    const [row] = await sql(`UPDATE artist_enquiries SET status = $2 WHERE id = $1 RETURNING *`, [req.params.id, req.validated.status]);
    if (!row) throw ApiError.notFound("This enquiry was not found.");
    sendSuccess(res, { data: toEnquiry(row) });
  }),
);
