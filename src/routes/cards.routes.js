import { Router } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { isVolunteerOnly } from "../services/access.service.js";
import { MAIN_MEMBER_ID, mainAccountIdNow, ranksOf } from "../services/referrals.service.js";

/**
 * A membership card and shareable digital card: membership number, name, photo, city and what the person is on Shyam Jagat Foundation,
 * with a QR code that opens the card's own page. A paid membership is valid for one year. The owner's card carries all their details; the public page shows a phone
 * number, email and address only if the owner switches that on. It is open only while the owner has sharing switched on.
 */

// Letters and digits that cannot be mistaken for one another (no 0/O, 1/I/L).
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const makeCode = () => Array.from(randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join("");

const CATEGORY_LABELS = { artist: "Artist", dancer: "Dancer", musician: "Musician", temple: "Temple", dharamshala: "Dharamshala", mandal: "Mandal" };

/**
 * A paid membership runs for one year from the day the person first paid (a payment given back in full does not count).
 * Returns { validFrom, validUntil }, or null for someone who has paid nothing.
 */
async function membershipOf(userId) {
  const [row] = await sql(
    `SELECT MIN(paid_at) AS valid_from, MIN(paid_at) + INTERVAL '1 year' AS valid_until
       FROM registration_payments WHERE user_id = $1 AND status = 'paid' AND net_amount_in_rupees > 0`,
    [userId],
  );
  return row?.valid_from ? { validFrom: row.valid_from, validUntil: row.valid_until } : null;
}

/** What a card says the person is: only what the team has approved, or what they have paid for. */
async function kindsOf(userId, isMember) {
  const [registrations, volunteer, paid, posts] = await Promise.all([
    sql(`SELECT DISTINCT type::text AS type FROM all_registrations WHERE user_id = $1 AND status = 'approved'`, [userId]),
    sql(`SELECT 1 FROM volunteers WHERE user_id = $1 AND status = 'approved'`, [userId]),
    sql(`SELECT 1 FROM registration_payments WHERE user_id = $1 AND status = 'paid' LIMIT 1`, [userId]),
    // their approved posts in the teams ("President, Shimla"), the most senior first
    sql(
      `SELECT d.name AS designation, b.name AS body FROM team_appointments a JOIN designations d ON d.id = a.designation_id JOIN org_bodies b ON b.id = a.body_id
        WHERE a.user_id = $1 AND a.status = 'approved' AND a.is_public ORDER BY d.rank, a.decided_at DESC LIMIT 2`,
      [userId],
    ).catch(() => []),
  ]);
  const kinds = posts.map((p) => (p.designation === "Member" ? `Member, ${p.body}` : `${p.designation}, ${p.body}`));
  if (isMember || paid.length > 0) kinds.push("Member");
  if (volunteer.length > 0) kinds.push("Volunteer");
  for (const r of registrations) kinds.push(CATEGORY_LABELS[r.type] ?? r.type);
  return kinds.length ? kinds : ["Devotee"];
}

/** The listings of this person that the team has approved, with the few details a card may show about each. */
const LISTINGS = `
  SELECT 'artist' AS type, id, NULL::text AS name, city::text AS city, state::text AS state, primary_specialty::text AS detail, profile_photo AS photo FROM artists WHERE user_id = $1 AND status = 'approved'
  UNION ALL SELECT 'dancer', id, NULL::text, city::text, state::text, primary_specialty::text, profile_photo FROM dancers WHERE user_id = $1 AND status = 'approved'
  UNION ALL SELECT 'musician', id, NULL::text, city::text, state::text, primary_specialty::text, profile_photo FROM musicians WHERE user_id = $1 AND status = 'approved'
  UNION ALL SELECT 'temple', id, temple_name::text, city::text, state::text, deity::text, primary_photo FROM temples WHERE user_id = $1 AND status = 'approved'
  UNION ALL SELECT 'dharamshala', id, name::text, NULL::text, state::text, distance_from_temple::text, cover_photo FROM dharamshalas WHERE user_id = $1 AND status = 'approved'
  UNION ALL SELECT 'mandal', id, mandal_name::text, city::text, state::text, mandal_type::text, logo FROM mandals WHERE user_id = $1 AND status = 'approved'`;

const place = (...parts) => parts.filter(Boolean).join(", ") || null;

/** "Jaipur, Rajasthan" as typed on the account: the last part is the state, the rest the city. */
function splitPlace(text) {
  const parts = String(text ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return { city: null, state: null };
  if (parts.length === 1) return { city: parts[0], state: null };
  return { city: parts.slice(0, -1).join(", "), state: parts.at(-1) };
}

/** "SJ-2026-00042": the year the person joined and their membership number (their card code until numbers exist). */
const membershipId = (row) =>
  row.member_no ? `SJ-${new Date(row.created_at).getFullYear()}-${String(row.member_no).padStart(5, "0")}` : `SJ-${row.card_code}`;

/** `own` is the owner looking at their own card, which carries all of their details. */
async function publicCard(row, { own = false } = {}) {
  const [kinds, listings, volunteers, membership, volunteerOnly, ranks, mainId] = await Promise.all([
    kindsOf(row.id, row.is_member),
    sql(LISTINGS, [row.id]),
    sql(`SELECT city, state, interests FROM volunteers WHERE user_id = $1 AND status = 'approved'`, [row.id]),
    membershipOf(row.id),
    isVolunteerOnly(row.id),
    ranksOf([row.id]).catch(() => new Map()),
    mainAccountIdNow(),
  ]);
  const volunteer = volunteers[0];
  // The city on the account, or else the one given on an approved registration.
  const registered = listings.find((l) => l.city || l.state) ?? volunteer;
  const location = row.location ?? place(registered?.city, registered?.state);
  const { city, state } = row.location ? splitPlace(row.location) : { city: registered?.city ?? null, state: registered?.state ?? null };
  const showPrivate = own || row.show_contact === "true";
  return {
    code: row.card_code,
    // the main account heads the foundation: number one
    memberId: mainId === row.id ? MAIN_MEMBER_ID : membershipId(row),
    name: row.full_name,
    photoUrl: row.avatar_url ?? listings.find((l) => !l.name && l.photo)?.photo ?? null,
    location,
    city,
    state,
    bio: row.bio ?? null,
    links: row.social_links ?? {},
    verified: Boolean(row.is_verified),
    memberSince: row.created_at,
    membership,
    kinds,
    listings: listings.map((l) => ({ type: l.type, id: l.id, label: CATEGORY_LABELS[l.type], name: l.name, detail: l.detail ?? null, city: place(l.city, l.state) })),
    seva: Array.isArray(volunteer?.interests) ? volunteer.interests : [],
    // no Refer & Earn for a volunteer-only account
    referralCode: volunteerOnly ? null : (row.referral_code ?? null),
    // their referral rank (Bronze 3 … Arc 1): the card wears its colour and medal
    rank: volunteerOnly ? null : (ranks.get(row.id) ?? null),
    // Phone, email and address: always on the owner's own card; for others only when the owner has chosen to show them.
    contact: showPrivate ? { phone: row.mobile, email: row.email } : null,
    // the postal address stays on the owner's own card: someone scanning it sees the town and state only
    address: own ? (row.address ?? null) : null,
  };
}

const cardUrl = (code) => `${env.siteUrl}/card/${code}`;

// The newer columns are read through to_jsonb, so cards keep working on a database that does not have them yet.
const SELECT = `SELECT id, full_name, email, mobile, avatar_url, location, bio, social_links, is_verified, is_member, created_at, card_code, card_enabled,
  to_jsonb(users) ->> 'referral_code' AS referral_code, to_jsonb(users) ->> 'card_show_contact' AS show_contact,
  to_jsonb(users) ->> 'member_no' AS member_no, to_jsonb(users) ->> 'address' AS address FROM users`;

/**
 * @openapi
 * /api/v1/me/card:
 *   get:
 *     tags: [Cards]
 *     summary: My digital card (made on first use), with its share link and whether sharing is on
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: The card }
 *   patch:
 *     tags: [Cards]
 *     summary: Switch sharing of my card on or off
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Saved }
 * /api/v1/cards/{code}:
 *   get:
 *     tags: [Cards]
 *     summary: A shared digital card, for anyone with its link (404 when sharing is off)
 *     responses:
 *       200: { description: The card }
 *       404: { description: No such card }
 */

/** The signed-in person's own card. Mounted at /api/v1/me/card. */
export const cardMeRouter = Router();

async function ensureCode(userId) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const [row] = await sql(`UPDATE users SET card_code = COALESCE(card_code, $2) WHERE id = $1 RETURNING card_code`, [userId, makeCode()]);
      return row.card_code;
    } catch (error) {
      if (error?.code !== "23505") throw error; // a code already taken: try another
    }
  }
  throw ApiError.serviceUnavailable("Could not make your card just now. Please try again.");
}

const mine = async (userId) => {
  await ensureCode(userId);
  const [row] = await sql(`${SELECT} WHERE id = $1`, [userId]);
  return { enabled: row.card_enabled, showContact: row.show_contact === "true", url: cardUrl(row.card_code), card: await publicCard(row, { own: true }) };
};

cardMeRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    sendSuccess(res, { data: await mine(req.user.id) });
  }),
);

const cardSettings = z
  .object({ enabled: z.boolean().optional(), showContact: z.boolean().optional() })
  .refine((v) => v.enabled !== undefined || v.showContact !== undefined, { message: "Nothing to change." });

cardMeRouter.patch(
  "/",
  requireAuth,
  validate(cardSettings),
  asyncHandler(async (req, res) => {
    const { enabled, showContact } = req.validated;
    await ensureCode(req.user.id);
    if (enabled !== undefined) await sql(`UPDATE users SET card_enabled = $2 WHERE id = $1`, [req.user.id, enabled]);
    if (showContact !== undefined) {
      await sql(`UPDATE users SET card_show_contact = $2 WHERE id = $1`, [req.user.id, showContact]).catch((error) => {
        if (error?.code === "42703") throw ApiError.serviceUnavailable("This setting is not available yet. Please try again later.");
        throw error;
      });
    }
    const message =
      enabled !== undefined
        ? enabled ? "Your card can now be shared." : "Your card is private again."
        : showContact ? "Your phone and email now show on your card." : "Your phone and email are hidden from your card.";
    sendSuccess(res, { message, data: await mine(req.user.id) });
  }),
);

/** A shared card. Mounted at /api/v1/cards. */
export const publicCardRouter = Router();

publicCardRouter.get(
  "/:code",
  asyncHandler(async (req, res) => {
    const code = String(req.params.code).toUpperCase();
    if (!/^[A-Z0-9]{6,12}$/.test(code)) throw ApiError.notFound("This card was not found.");
    const [row] = await sql(`${SELECT} WHERE card_code = $1 AND card_enabled = TRUE AND deleted_at IS NULL AND is_blocked = FALSE AND role <> 'admin'`, [code]);
    // A card that is off looks exactly like a card that does not exist.
    if (!row) throw ApiError.notFound("This card was not found.");
    sendSuccess(res, { data: await publicCard(row) });
  }),
);
