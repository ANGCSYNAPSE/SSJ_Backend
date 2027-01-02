import { Router } from "express";
import { z } from "zod";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { attachUserIfPresent } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { clientOf } from "../utils/client.js";

/**
 * Likes on the Artists page, open to everyone: a signed-in person is counted by their account (so their name is kept),
 * anyone else by the browser they use (a random id it keeps), with the address and place the like came from. One like per
 * person or browser per artist, and a few per address per artist at most, so clearing the browser does not stuff the
 * count. Everyone sees the counts; the most liked come first. A change is pushed at once to every open Artists page and
 * artist page over one stream (server-sent events), so counts move live without a refresh.
 */
export const artistLikesRouter = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** the most likes one address may give one artist without an account (a family on one Wi-Fi, a shop) */
export const PER_ADDRESS = 5;
const visitorId = z.string().trim().regex(/^[A-Za-z0-9-]{16,64}$/);

const missingTable = (error) => ["42P01", "42703"].includes(error?.code);
const orEmpty = (error) => (missingTable(error) ? [] : Promise.reject(error));

/** The open streams, each a response kept open. One process serves the API, so a list in memory reaches everyone. */
const listeners = new Set();

function broadcast(message) {
  const line = `data: ${JSON.stringify(message)}\n\n`;
  for (const res of listeners) {
    try {
      res.write(line);
    } catch {
      listeners.delete(res);
    }
  }
}

async function countOf(artistId) {
  const [row] = await sql(`SELECT COUNT(*)::int AS n FROM artist_likes WHERE artist_id = $1`, [artistId]);
  return row?.n ?? 0;
}

/** Whether this id is an artist's page that is public now (an approved registration or an approved artist role). */
export async function isArtist(id) {
  const [row] = await sql(
    `SELECT 1 FROM all_registrations WHERE id = $1 AND status = 'approved' AND type::text IN ('artist','dancer','musician')
     UNION ALL SELECT 1 FROM custom_role_requests WHERE id = $1 AND status = 'approved'
     LIMIT 1`,
    [id],
  ).catch(() => []);
  return Boolean(row);
}

/**
 * @openapi
 * /api/v1/artist-likes:
 *   get:
 *     tags: [Registrations]
 *     summary: Likes of every artist ({ counts, mine }); mine are this account's or this browser's
 *     parameters:
 *       - { in: query, name: visitor, schema: { type: string }, description: "this browser's id" }
 *     responses:
 *       200: { description: "counts: { artistId: number }, mine: artistId[]" }
 */
artistLikesRouter.get(
  "/",
  attachUserIfPresent,
  asyncHandler(async (req, res) => {
    const visitor = visitorId.safeParse(req.query.visitor);
    const who = req.user?.id ?? null;
    const browser = visitor.success ? visitor.data : null;
    const [rows, mine] = await Promise.all([
      sql(`SELECT artist_id, COUNT(*)::int AS n FROM artist_likes GROUP BY artist_id`).catch(orEmpty),
      who || browser
        ? sql(`SELECT DISTINCT artist_id FROM artist_likes WHERE user_id = $1 OR visitor_id = $2`, [who, browser]).catch(orEmpty)
        : [],
    ]);
    res.set("Cache-Control", "no-store");
    sendSuccess(res, { data: { counts: Object.fromEntries(rows.map((r) => [r.artist_id, r.n])), mine: mine.map((r) => r.artist_id) } });
  }),
);

/**
 * @openapi
 * /api/v1/artist-likes/stream:
 *   get:
 *     tags: [Registrations]
 *     summary: A live stream of like counts (text/event-stream), each message { id, count }
 */
artistLikesRouter.get("/stream", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // nginx passes each message on at once instead of holding it in its buffer
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  res.write("retry: 5000\n\n");
  listeners.add(res);
  // a comment now and then keeps the connection open through proxies that close quiet ones
  const beat = setInterval(() => res.write(": beat\n\n"), 25_000);
  req.on("close", () => {
    clearInterval(beat);
    listeners.delete(res);
  });
});

/**
 * @openapi
 * /api/v1/artist-likes/{id}:
 *   put:
 *     tags: [Registrations]
 *     summary: Like an artist (liked true) or take the like back (liked false), signed in or not
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { liked: { type: boolean }, visitor: { type: string } } }
 */
artistLikesRouter.put(
  "/:id",
  attachUserIfPresent,
  validate(z.object({ liked: z.boolean(), visitor: visitorId.optional() }).strict()),
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!UUID.test(id) || !(await isArtist(id))) throw ApiError.notFound("This artist was not found.");
    const { liked, visitor } = req.validated;
    const who = req.user?.id ?? null;
    if (!who && !visitor) throw ApiError.badRequest("Reload the page and try again.");
    const place = clientOf(req);
    try {
      if (liked && who) {
        // a like this browser gave before signing in becomes theirs, so it is not counted twice
        const [claimed] = visitor
          ? await sql(
              `UPDATE artist_likes SET user_id = $2 WHERE artist_id = $1 AND visitor_id = $3 AND user_id IS NULL
               AND NOT EXISTS (SELECT 1 FROM artist_likes WHERE artist_id = $1 AND user_id = $2) RETURNING id`,
              [id, who, visitor],
            )
          : [];
        if (!claimed)
          await sql(
            `INSERT INTO artist_likes (artist_id, user_id, visitor_id, ip, city, region, country) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT DO NOTHING`,
            [id, who, visitor ?? null, place.ip, place.city, place.region, place.country],
          );
      } else if (liked) {
        const [{ n }] = await sql(`SELECT COUNT(*)::int AS n FROM artist_likes WHERE artist_id = $1 AND ip = $2 AND user_id IS NULL`, [id, place.ip]);
        if (place.ip && n >= PER_ADDRESS) throw ApiError.tooManyRequests("This artist already has enough likes from your network. Sign in to add yours.");
        await sql(
          `INSERT INTO artist_likes (artist_id, visitor_id, ip, city, region, country) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING`,
          [id, visitor, place.ip, place.city, place.region, place.country],
        );
      } else {
        await sql(`DELETE FROM artist_likes WHERE artist_id = $1 AND (user_id = $2 OR visitor_id = $3)`, [id, who, visitor ?? null]);
      }
    } catch (error) {
      if (missingTable(error)) throw ApiError.badRequest("Likes are not switched on yet.");
      throw error;
    }
    const count = await countOf(id);
    broadcast({ id, count });
    sendSuccess(res, { data: { id, count, liked } });
  }),
);
