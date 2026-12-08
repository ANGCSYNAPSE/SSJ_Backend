import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { authLimiter } from "../middleware/rateLimiter.js";
import { validate } from "../middleware/validate.js";
import { NotificationModel } from "../models/notification.model.js";
import { codeOnScreen, sendOtpSms, smsAvailable } from "../services/sms.service.js";

/** Phone verification for the signed-in person. Mounted at /api/v1/me/mobile. */
export const mobileRouter = Router();

const OTP_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const RESEND_AFTER_SECONDS = 45;
const MAX_SENDS_PER_HOUR = 5;

const channel = z.enum(["mobile", "whatsapp"]).default("mobile");
const sendSchema = z.object({ channel }).strict();
const verifySchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code."), channel }).strict();

// the mobile code keeps its old form, so a code sent before this change still works
const hash = (userId, number, code, ch = "mobile") =>
  createHmac("sha256", env.jwt.refreshSecret).update(`${ch === "mobile" ? "mobile" : ch}:${userId}:${number}:${code}`).digest("hex");
const same = (a, b) => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
};
const mask = (mobile) => `${"•".repeat(Math.max(0, String(mobile).length - 3))}${String(mobile).slice(-3)}`;

/**
 * @openapi
 * /api/v1/me/mobile/send-otp:
 *   post:
 *     tags: [Account]
 *     summary: Text a 6-digit code to the signed-in person's mobile number
 *     description: "One code every 45 seconds, five an hour. The code is valid for 10 minutes. 503 when SMS is not switched on."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ sent, mobile (masked), minutes, resendAfterSeconds } or { alreadyVerified }" }
 *       429: { description: Too many requests }
 *       503: { description: SMS is not available }
 * /api/v1/me/mobile/verify-otp:
 *   post:
 *     tags: [Account]
 *     summary: Confirm the code that was texted; marks the phone verified
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ verified: true }" }
 *       400: { description: Wrong or expired code }
 */
/**
 * The number a channel verifies, and whether it is verified already. WhatsApp on the mobile number is verified with the mobile
 * number; a WhatsApp number of its own is verified on its own (and becomes unverified when it changes).
 */
async function target(userId, ch) {
  const [u] = await sql(
    `SELECT u.mobile, u.mobile_verified_at, to_jsonb(u) ->> 'whatsapp' AS whatsapp, COALESCE((to_jsonb(u) ->> 'whatsapp_same')::boolean, TRUE) AS whatsapp_same,
            to_jsonb(u) ->> 'whatsapp_verified_number' AS whatsapp_verified_number
       FROM users u WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [userId],
  );
  if (!u) throw ApiError.notFound("Account not found.");
  if (ch === "mobile" || u.whatsapp_same) {
    if (ch === "whatsapp" && !u.mobile) throw ApiError.badRequest("Add your mobile number first.");
    return { channel: "mobile", number: u.mobile, verified: Boolean(u.mobile_verified_at), label: ch === "whatsapp" ? "WhatsApp" : "Phone" };
  }
  if (!u.whatsapp) throw ApiError.badRequest("Add your WhatsApp number first, in your personal details.");
  return { channel: "whatsapp", number: u.whatsapp, verified: u.whatsapp_verified_number === u.whatsapp, label: "WhatsApp" };
}

mobileRouter.post(
  "/send-otp",
  requireAuth,
  authLimiter,
  validate(sendSchema),
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const t = await target(userId, req.validated.channel);
    if (t.verified) return sendSuccess(res, { message: `Your ${t.label} number is already verified.`, data: { alreadyVerified: true } });
    if (!smsAvailable()) throw ApiError.serviceUnavailable("Phone verification is not switched on yet. Please try again later.");

    const [row] = await sql(`SELECT *, EXTRACT(EPOCH FROM (NOW() - sent_at)) AS since_sent FROM mobile_otps WHERE user_id = $1 AND channel = $2`, [userId, t.channel]);
    if (row && Number(row.since_sent) < RESEND_AFTER_SECONDS) {
      const wait = Math.ceil(RESEND_AFTER_SECONDS - Number(row.since_sent));
      throw ApiError.tooManyRequests(`Please wait ${wait} seconds before asking for another code.`);
    }
    const [{ in_window }] = row ? await sql(`SELECT (NOW() - $1::timestamptz) < INTERVAL '1 hour' AS in_window`, [row.window_started_at]) : [{ in_window: false }];
    if (row && in_window && row.send_count >= MAX_SENDS_PER_HOUR) throw ApiError.tooManyRequests("Too many codes were requested. Please try again in an hour.");

    // a random 6-digit code; only its hash is kept
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await sendOtpSms({ to: t.number, code, minutes: OTP_MINUTES }); // nothing is stored if the text could not be sent

    await sql(
      `INSERT INTO mobile_otps (user_id, channel, mobile, code_hash, expires_at, sent_at, send_count, window_started_at)
       VALUES ($1, $6, $2, $3, NOW() + ($4 || ' minutes')::interval, NOW(), 1, NOW())
       ON CONFLICT (user_id, channel) DO UPDATE SET
         mobile = EXCLUDED.mobile, code_hash = EXCLUDED.code_hash, attempts = 0, expires_at = EXCLUDED.expires_at, sent_at = NOW(),
         send_count = CASE WHEN $5::boolean THEN mobile_otps.send_count + 1 ELSE 1 END,
         window_started_at = CASE WHEN $5::boolean THEN mobile_otps.window_started_at ELSE NOW() END`,
      [userId, t.number, hash(userId, t.number, code, t.channel), String(OTP_MINUTES), Boolean(row && in_window), t.channel],
    );

    const onScreen = codeOnScreen();
    sendSuccess(res, {
      message: onScreen ? "Here is your code." : `We sent a code to your ${t.label} number.`,
      data: {
        sent: true,
        channel: t.channel,
        mobile: mask(t.number),
        minutes: OTP_MINUTES,
        resendAfterSeconds: RESEND_AFTER_SECONDS,
        // our own codes (no SMS service yet): the app fills it in
        ...(onScreen ? { code } : {}),
      },
    });
  }),
);

mobileRouter.post(
  "/verify-otp",
  requireAuth,
  authLimiter,
  validate(verifySchema),
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const t = await target(userId, req.validated.channel);
    if (t.verified) return sendSuccess(res, { message: `Your ${t.label} number is already verified.`, data: { verified: true } });

    const [otp] = await sql(`SELECT * FROM mobile_otps WHERE user_id = $1 AND channel = $2`, [userId, t.channel]);
    // a code sent to an earlier number is useless once the number has changed
    if (!otp || otp.mobile !== t.number || new Date(otp.expires_at) < new Date()) throw ApiError.badRequest("This code has expired. Please ask for a new one.");
    if (otp.attempts >= MAX_ATTEMPTS) throw ApiError.tooManyRequests("Too many wrong codes. Please ask for a new one.");

    if (!same(hash(userId, t.number, req.validated.code, t.channel), otp.code_hash)) {
      await sql(`UPDATE mobile_otps SET attempts = attempts + 1 WHERE user_id = $1 AND channel = $2`, [userId, t.channel]);
      const left = MAX_ATTEMPTS - otp.attempts - 1;
      throw ApiError.badRequest(left > 0 ? `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.` : "That code is not right. Please ask for a new one.");
    }

    if (t.channel === "mobile") await sql(`UPDATE users SET mobile_verified_at = NOW() WHERE id = $1`, [userId]);
    else await sql(`UPDATE users SET whatsapp_verified_number = $2, whatsapp_verified_at = NOW() WHERE id = $1`, [userId, t.number]);
    await sql(`DELETE FROM mobile_otps WHERE user_id = $1 AND channel = $2`, [userId, t.channel]);
    await NotificationModel.notify(userId, {
      kind: "success",
      category: "registration",
      title: `${t.label} verified`,
      message: `Your ${t.label === "Phone" ? "mobile" : t.label} number is verified. Thank you!`,
      link: "/profile",
      dedupeKey: `${t.channel}-verified:${t.number}`,
    });
    sendSuccess(res, { message: `${t.label} verified.`, data: { verified: true, channel: t.channel } });
  }),
);
