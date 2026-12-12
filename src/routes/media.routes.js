import { Router } from "express";
import { Readable } from "node:stream";
import { MEDIA_KEY, readFile } from "../services/media.service.js";

/**
 * Serves files kept in the private Neon "uploads" bucket: GET /api/v1/media/<key>.
 * Each key is used once and never overwritten, so browsers and the CDN may keep a file for a year.
 * Mounted before the API's rate limit: a page can show many pictures, and these reads are cheap and cached.
 */
export const mediaRouter = Router();

mediaRouter.get(/^\/(.+)$/, async (req, res, next) => {
  try {
    const key = req.params[0];
    if (!MEDIA_KEY.test(key)) return res.status(404).json({ success: false, message: "Not found.", errors: null });
    const file = await readFile(key);
    if (!file?.Body) return res.status(404).json({ success: false, message: "Not found.", errors: null });

    res.setHeader("Content-Type", file.ContentType || "application/octet-stream");
    if (file.ContentLength != null) res.setHeader("Content-Length", String(file.ContentLength));
    if (file.ETag) res.setHeader("ETag", file.ETag);
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    // the website and the admin show these pictures from another address
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    // a file opened on its own can never run as a page (an older upload may be an SVG, which can hold a script)
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (req.headers["if-none-match"] && req.headers["if-none-match"] === file.ETag) return res.status(304).end();

    const body = file.Body instanceof Readable ? file.Body : Readable.fromWeb(file.Body.transformToWebStream());
    body.on("error", next).pipe(res);
  } catch (error) {
    next(error);
  }
});
