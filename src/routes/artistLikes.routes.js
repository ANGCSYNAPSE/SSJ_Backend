import { Router } from "express";
import { z } from "zod";
import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { attachUserIfPresent, requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";

/**
 * Likes on the Artists page: one per signed-in person per artist. Everyone sees the counts; the most liked come first. A
 * change is pushed at once to every open Artists page and artist page over one stream (server-sent events), so counts move
 * live without a refresh.
 */
export const artistLikesRouter = Router();

const missingTable = (error) => ["42P01", "42703"].includes(error?.code);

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
async function isArtist(id) {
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
 *     summary: Likes of every artist ({ counts, mine }); mine only when signed in
 *     responses:
 *       200: { description: "counts: { artistId: number }, mine: artistId[]" }
 */
artistLikesRouter.get(
  "/",
  attachUserIfPresent,
  asyncHandler(async (req, res) => {
    const [rows, mine] = await Promise.all([
      sql(`SELECT artist_id, COUNT(*)::int AS n FROM artist_likes GROUP BY artist_id`).catch((e) => (missingTable(e) ? [] : Promise.reject(e))),
      req.user ? sql(`SELECT artist_id FROM artist_likes WHERE user_id = $1`, [req.user.id]).catch((e) => (missingTable(e) ? [] : Promise.reject(e))) : [],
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
 *     summary: Like an artist (liked true) or take the like back (liked false)
 *     security: [{ bearerAuth: [] }]
 */
artistLikesRouter.put(
  "/:id",
  requireAuth,
  validate(z.object({ liked: z.boolean() }).strict()),
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || !(await isArtist(id))) throw ApiError.notFound("This artist was not found.");
    const { liked } = req.validated;
    try {
      if (liked) await sql(`INSERT INTO artist_likes (artist_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, req.user.id]);
      else await sql(`DELETE FROM artist_likes WHERE artist_id = $1 AND user_id = $2`, [id, req.user.id]);
    } catch (error) {
      if (missingTable(error)) throw ApiError.badRequest("Likes are not switched on yet.");
      throw error;
    }
    const count = await countOf(id);
    broadcast({ id, count });
    sendSuccess(res, { data: { id, count, liked } });
  }),
);
