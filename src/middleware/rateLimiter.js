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

/**
 * Baseline limit applied to the whole API. Reading pages is cheap and a single page can make many calls, so
 * reads get a much larger allowance than changes. Logins, signup, contact and codes keep their own tight limits.
 */
export const apiLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: (req) => (req.method === "GET" || req.method === "HEAD" ? 2000 : 400),
  keyGenerator: personKey,
});

/** The signup availability check can reveal which emails are registered, so keep it modest. */
export const availabilityLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 60,
});

/** Tighter limit on credential endpoints to slow brute-force attempts. */
export const authLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
});

/**
 * The signup steps (code, resend, payment) are several calls per person, so the limit is looser than
 * for login; each code also has its own cap on wrong tries. Only failed requests count.
 */
export const signupFlowLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 40,
  skipSuccessfulRequests: true,
});

/** Photos sent during signup go to the image host, so one visitor can only send a few in a while. */
export const signupPhotoLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 12,
});

/** The contact form is public and sends an email, so one visitor can only send a few messages in a while. */
export const contactLimiter = rateLimit({
  ...shared,
  windowMs: 15 * 60 * 1000,
  max: 5,
});
