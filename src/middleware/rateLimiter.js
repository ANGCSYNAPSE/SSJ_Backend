import rateLimit from "express-rate-limit";
import { verifyAccessToken } from "../utils/tokens.js";

const shared = {
  // Tests make many deliberate bad requests in a row; they must not trip the limits.
  skip: () => process.env.NODE_ENV === "test",
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many requests. Please try again later.",
    errors: null,
  },
};

/**
 * Who a request is counted against. A signed-in person is counted by their account, so people who share one
 * address (a family on one Wi-Fi, an office, or every visitor whose call the website forwards) do not use up
 * each other's allowance. Anyone else is counted by address.
 */
function personKey(req) {
  const [scheme, token] = (req.headers.authorization ?? "").split(" ");
  if (scheme === "Bearer" && token) {
    try {
      return `user:${verifyAccessToken(token).sub}`;
    } catch {
      // an expired or bad token is counted by address
    }
  }
  return `ip:${req.ip}`;
}

/*
 * Why the per-address numbers below are generous: the website forwards every visitor's call through Vercel, so
 * the API sees a few shared Vercel addresses, not each visitor's own. A tight per-address limit would then lock
 * out everyone at once (an event with a thousand sign-ups). Guessing stays blocked by the per-code and
 * per-account caps (5 wrong tries) in the services, which do not depend on the address.
 */

/**
 * Baseline limit applied to the whole API. Reading pages is cheap and a single page can make many calls, so
 * reads get a much larger allowance than changes. Logins, signup, contact and codes keep their own tight limits.
 */
export const apiLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: (req) => (req.method === "GET" || req.method === "HEAD" ? 6000 : 2000),
  keyGenerator: personKey,
});

/** The signup availability check can reveal which emails are registered, so keep it modest. */
export const availabilityLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 900,
});

/** Tighter limit on credential endpoints to slow brute-force attempts. */
export const authLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 150,
  skipSuccessfulRequests: true,
});

/**
 * The signup steps (code, resend, payment) are several calls per person, so the limit is looser than
 * for login; each code also has its own cap on wrong tries. Only failed requests count.
 */
export const signupFlowLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 600,
  skipSuccessfulRequests: true,
});

/** Photos sent during signup go to the image host, so one visitor can only send a few in a while. */
export const signupPhotoLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 400,
});

/** The contact form is public and sends an email, so one visitor can only send a few messages in a while. */
export const contactLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 40,
});
