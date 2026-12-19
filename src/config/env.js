import dotenv from "dotenv";

dotenv.config();

/** Reads a required variable, failing fast at boot rather than at first use. */
function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}. See backend/.env.example.`,
    );
  }
  return value;
}

/**
 * The public website's address, used in QR codes, certificates and emails. On the live server a missing or localhost
 * SITE_URL falls back to the real site, so nobody is ever handed a link that only opens on a developer's computer.
 */
export function siteUrlFrom(value, nodeEnv) {
  const url = (value ?? "").trim().replace(/\/+$/, "");
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);
  if (nodeEnv === "production" && (!url || isLocal)) return "https://www.shyamjagat.com";
  return url || "http://localhost:3000";
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 5000),

  databaseUrl: required("DATABASE_URL"),

  jwt: {
    accessSecret: required("JWT_ACCESS_SECRET"),
    refreshSecret: required("JWT_REFRESH_SECRET"),
    accessTtl: process.env.JWT_ACCESS_TTL ?? "12h",
    refreshTtl: process.env.JWT_REFRESH_TTL ?? "7d",
    // Two requests can carry the same refresh cookie at once (a page loading twice, two tabs, React's double render in
    // development). The second one arrives just after the first swapped the token. Within this many seconds that is
    // treated as the same person, not as a copied token.
    reuseGraceSeconds: Number(process.env.REFRESH_REUSE_GRACE_SECONDS ?? 15),
  },

  // Comma-separated list of allowed browser origins. Trailing slashes are
  // stripped defensively — a browser's `Origin` header never has one, so a
  // stored value like "https://x.vercel.app/" would otherwise never match
  // and silently fail CORS (the same class of bug a trailing slash caused
  // in the frontend's API_URL).
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:3000")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean),

  bcryptRounds: Number(process.env.BCRYPT_ROUNDS ?? 12),

  uploads: {
    maxMb: Number(process.env.MAX_UPLOAD_MB ?? 8),
  },

  // Where uploads are stored: "cloudinary" (default), "s3" (the AWS bucket behind CloudFront) or "neon" (the branch's
  // "uploads" bucket). See services/media.service.js.
  // Vercel reserves the AWS_* names (and sets AWS_REGION to its own region), so on Vercel use the NEON_S3_* names;
  // locally, the AWS_* values that `neon deploy` writes are read when the NEON_S3_* ones are not set.
  media: {
    store: (process.env.MEDIA_STORE ?? "cloudinary").toLowerCase(),
    bucket: process.env.NEON_S3_BUCKET ?? "uploads",
    // This API's own public address, used to build the address of each stored file.
    publicBase: (process.env.API_PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 5000}`).replace(/\/+$/, ""),
    // MEDIA_STORE=s3: own names on purpose, so the AWS_* values Neon writes into .env never send uploads to Neon.
    // No keys on the AWS server: it uses its own IAM role. MEDIA_S3_ACCESS_KEY_ID / _SECRET_ACCESS_KEY only where there is no role.
    aws: {
      bucket: process.env.MEDIA_S3_BUCKET ?? "",
      region: process.env.MEDIA_S3_REGION ?? "ap-south-1",
      // the address the files are read from (CloudFront), e.g. https://media.example.org
      publicUrl: (process.env.MEDIA_PUBLIC_URL ?? "").replace(/\/+$/, ""),
      accessKeyId: process.env.MEDIA_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.MEDIA_S3_SECRET_ACCESS_KEY,
    },
    s3: {
      endpoint: process.env.NEON_S3_ENDPOINT ?? process.env.AWS_ENDPOINT_URL_S3,
      region: process.env.NEON_S3_REGION ?? process.env.AWS_REGION ?? "us-east-2",
      accessKeyId: process.env.NEON_S3_ACCESS_KEY_ID ?? process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.NEON_S3_SECRET_ACCESS_KEY ?? process.env.AWS_SECRET_ACCESS_KEY,
    },
  },

  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    apiKey: process.env.CLOUDINARY_API_KEY,
    apiSecret: process.env.CLOUDINARY_API_SECRET,
  },

  // Where the admin panel lives; password reset emails link back to it.
  adminUrl: (process.env.ADMIN_URL ?? "http://localhost:5173").replace(/\/+$/, ""),
  // The public website; emails link back to it.
  // Where people write about payments and refunds; shown in receipts and refund emails.
  supportEmail: process.env.SUPPORT_EMAIL ?? "shyamjagatindia@gmail.com",
  // Where a message sent through the website's contact form is emailed.
  contactInbox: process.env.CONTACT_INBOX_EMAIL ?? "shyamjagatindia@gmail.com",
  siteUrl: siteUrlFrom(process.env.SITE_URL, process.env.NODE_ENV),
  // While online payment is not working, a person may skip the registration fee and pay it later; nobody is held back for
  // not having paid. Switch payments back on by setting PAYMENTS_PAUSED=false. (Tests expect payment, unless they say so.)
  paymentsPaused: process.env.PAYMENTS_PAUSED ? process.env.PAYMENTS_PAUSED === "true" : process.env.NODE_ENV !== "test",
  // The old one-step signup skips the email code and the payment, so it stays off unless a test needs it.
  allowDirectSignup: process.env.ALLOW_DIRECT_SIGNUP === "true",
  passwordResetTtlMinutes: Number(process.env.PASSWORD_RESET_TTL_MINUTES ?? 30),

  // Optional. Without SMTP_HOST, reset links are printed to the server log
  // instead of emailed (fine for local development).
  smtp: {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 587),
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.SMTP_FROM ?? "Shyam Jagat Foundation <no-reply@shyamjagat.com>",
  },

  // Text messages. Empty until an SMS provider is chosen; signup then offers email only.
  sms: {
    provider: process.env.SMS_PROVIDER,
  },

  // Sign in with Google: the OAuth client id (public; no secret is needed to check Google's ID tokens).
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID,
  },

  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID,
    keySecret: process.env.RAZORPAY_KEY_SECRET,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
    apiBase: process.env.RAZORPAY_API_BASE ?? "https://api.razorpay.com/v1",
    // The largest single payment the Razorpay account allows, in rupees. A bigger order is refused with a plain
    // message before Razorpay is called (it would answer with a raw 400).
    maxOrderAmount: Number(process.env.RAZORPAY_MAX_ORDER_AMOUNT ?? 500000),
  },
};

export const isProduction = env.nodeEnv === "production";
