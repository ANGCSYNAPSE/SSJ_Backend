import { ApiError } from "../utils/ApiError.js";
import { sendError } from "../utils/apiResponse.js";
import { isProduction } from "../config/env.js";

/** Terminal 404 for any path no router claimed. */
export function notFoundHandler(req, _res, next) {
  next(ApiError.notFound(`Route not found: ${req.method} ${req.originalUrl}`));
}

/* eslint-disable no-unused-vars -- Express identifies error middleware by arity. */
export function errorHandler(err, _req, res, _next) {
  if (err instanceof ApiError) {
    return sendError(res, {
      status: err.statusCode,
      message: err.message,
      errors: err.errors,
    });
  }

  // A file that is too big (or too many files): the person can fix it, so it is not a server fault.
  if (err.name === "MulterError") {
    return sendError(res, {
      status: 400,
      message: err.code === "LIMIT_FILE_SIZE" ? "This file is too large. Please choose a smaller one." : "This file could not be accepted.",
    });
  }

  // Unique violation that slipped past the pre-checks (e.g. a race between
  // two concurrent signups for the same email, or a duplicate slug).
  if (err.code === "23505") {
    return sendError(res, {
      status: 409,
      message: "That value is already in use — please choose a different one.",
    });
  }

  console.error("Unhandled error:", err);

  return sendError(res, {
    status: 500,
    message: isProduction
      ? "Something went wrong. Please try again."
      : err.message,
  });
}
