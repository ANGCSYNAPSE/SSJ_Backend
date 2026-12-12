import multer from "multer";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { realTypeOf } from "../utils/fileType.js";

const ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
  // Registration forms: portfolio media and supporting documents.
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

// Buffered in memory rather than written to disk — the route handler streams
// the buffer straight to Cloudinary, since local disk storage doesn't
// survive between requests on serverless hosts like Vercel.
const storage = multer.memoryStorage();

/** A profile photo: an ordinary picture only, at most 4 MB. */
export const photoUpload = multer({
  storage,
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      return cb(ApiError.badRequest("Please choose a JPG, PNG or WebP picture."));
    }
    return cb(null, true);
  },
});

export const upload = multer({
  storage,
  limits: { fileSize: env.uploads.maxMb * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return cb(ApiError.badRequest(`Unsupported file type: ${file.mimetype}`));
    }
    return cb(null, true);
  },
});

/**
 * After the upload: looks at the file itself, as the type that came with it is only what the sender says it is. The file goes
 * on under the type found (a PNG named .jpg is fine), and anything that is not one of the types allowed here is refused.
 * `allowed`: the types this place takes.
 */
export const checkFile =
  (allowed = ALLOWED_MIME, message = "This file could not be accepted. Please choose a photo (JPG, PNG, WebP, GIF), a PDF, a Word file, or an MP3 or MP4.") =>
  (req, _res, next) => {
    if (!req.file) return next();
    const real = realTypeOf(req.file.buffer, req.file.mimetype);
    if (!real || !allowed.has(real)) return next(ApiError.badRequest(message));
    req.file.mimetype = real;
    return next();
  };

export const checkPhoto = checkFile(new Set(["image/jpeg", "image/png", "image/webp"]), "Please choose a JPG, PNG or WebP picture.");
