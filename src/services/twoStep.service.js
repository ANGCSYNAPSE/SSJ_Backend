import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { sendSignInCodeEmail } from "./mail.service.js";

/**
 * The second step of an admin's sign-in: a 6-digit code to their email after the right password. Each admin switches it on
 * for themselves, by entering a code that reached them, so nobody is locked out by an email address that does not work.
 * ADMIN_TWO_STEP=off in the environment turns it off for everyone (for an admin who has lost their mailbox).
 */
const CODE_MINUTES = 10;
const RESEND_SECONDS = 45;
const MAX_ATTEMPTS = 5;
const MAX_PER_HOUR = 6;

const notReady = (error) => error?.code === "42P01" || error?.code === "42703";
const hash = (userId, id, code) => createHmac("sha256", env.jwt.refreshSecret).update(`two-step:${userId}:${id}:${code}`).digest("hex");
const same = (a, b) => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
};
const mask = (email) => email.replace(/^(.{1,2})[^@]*/, "$1****");

/** Whether this account must give a code after its password. */
export async function twoStepOn(userId) {
  if (process.env.ADMIN_TWO_STEP === "off") return false;
  const [row] = await sql(`SELECT to_jsonb(users) ->> 'two_step' AS on_now FROM users WHERE id = $1`, [userId]);
  return row?.on_now === "true";
}

export async function setTwoStep(userId, on) {
  await sql(`UPDATE users SET two_step = $2 WHERE id = $1`, [userId, on]);
}

/**
 * Emails a code. `purpose`: "sign_in" (the password was right) or "turn_on". Asked again within 45 seconds, the code already
 * sent stands. Returns { challenge, email (masked), minutes, resendAfterSeconds }.
 */
export async function sendCode(user, { purpose, remember = true }) {
  try {
    const [row] = await sql(
      `SELECT id, EXTRACT(EPOCH FROM (NOW() - sent_at)) AS since_sent, send_count, attempts, expires_at > NOW() AS live,
              (NOW() - window_started_at) < INTERVAL '1 hour' AS in_window
         FROM sign_in_codes WHERE user_id = $1 AND purpose = $2`,
      [user.id, purpose],
    );
    const answer = (challenge) => ({ challenge, email: mask(user.email), minutes: CODE_MINUTES, resendAfterSeconds: RESEND_SECONDS });
    if (row && row.live && row.attempts < MAX_ATTEMPTS && Number(row.since_sent) < RESEND_SECONDS) {
      await sql(`UPDATE sign_in_codes SET remember = $3 WHERE user_id = $1 AND purpose = $2`, [user.id, purpose, remember]);
      return answer(row.id);
    }
    if (row?.in_window && row.send_count >= MAX_PER_HOUR) throw ApiError.tooManyRequests("Too many codes were sent. Please try again in an hour.");

    const id = randomUUID();
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await sendSignInCodeEmail({ to: user.email, fullName: user.fullName, code, minutes: CODE_MINUTES });
    await sql(
      `INSERT INTO sign_in_codes (user_id, purpose, id, code_hash, remember, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(mins => $6))
       ON CONFLICT (user_id, purpose) DO UPDATE SET
         id = EXCLUDED.id, code_hash = EXCLUDED.code_hash, remember = EXCLUDED.remember, attempts = 0, expires_at = EXCLUDED.expires_at, sent_at = NOW(),
         send_count = CASE WHEN $7::boolean THEN sign_in_codes.send_count + 1 ELSE 1 END,
         window_started_at = CASE WHEN $7::boolean THEN sign_in_codes.window_started_at ELSE NOW() END`,
      [user.id, purpose, id, hash(user.id, id, code), remember, CODE_MINUTES, Boolean(row?.in_window)],
    );
    return answer(id);
  } catch (error) {
    if (notReady(error)) throw ApiError.serviceUnavailable("Two-step sign-in needs the latest database update first.");
    throw error;
  }
}

/** Checks a code and uses it up. Returns { userId, remember }; every wrong answer says the same thing. */
export async function checkCode({ challenge, code, purpose }) {
  const refused = ApiError.badRequest("That code is not right or has expired. Please check it, or ask for a new one.");
  // the try is counted before the code is looked at, so many guesses at once cannot get past the limit
  const [row] = await sql(
    `UPDATE sign_in_codes SET attempts = attempts + 1 WHERE id = $1 AND purpose = $2 AND expires_at > NOW() AND attempts < $3 RETURNING user_id, code_hash, remember`,
    [challenge, purpose, MAX_ATTEMPTS],
  );
  if (!row || !same(hash(row.user_id, challenge, code), row.code_hash)) throw refused;
  // used once: of two answers at the same moment, only one is let in
  const used = await sql(`DELETE FROM sign_in_codes WHERE id = $1 RETURNING id`, [challenge]);
  if (!used.length) throw refused;
  return { userId: row.user_id, remember: row.remember };
}

/** The account a sign-in is waiting on, for "send again". */
export async function waitingFor(challenge) {
  const [row] = await sql(`SELECT user_id, remember FROM sign_in_codes WHERE id = $1 AND purpose = 'sign_in' AND expires_at > NOW() - INTERVAL '30 minutes'`, [challenge]);
  if (!row) throw ApiError.badRequest("Please sign in again.");
  return { userId: row.user_id, remember: row.remember };
}
