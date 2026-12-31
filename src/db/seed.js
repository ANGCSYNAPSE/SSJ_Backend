import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import { connectionOptions } from "../config/postgres.js";
import pg from "pg";

/**
 * Seeds the accounts a brand-new database needs, so it can be used right away:
 *   - the platform administrator (adminn@gmail.com), who signs in to the admin panel;
 *   - the main account, Dr Puneet Aggarwal, member number 1 (membership ID SJ-0001), at the top of the referral tree: every
 *     member is somewhere below him. He is made the tree's root (referral_rules.rootUserId) unless another main account has
 *     already been chosen.
 * Runs automatically at the end of `npm run migrate`, and on its own with `npm run seed`.
 *
 * Safe to run any number of times: an account is only inserted when no live user has that email (or that id) yet, so an
 * existing account, and any password changed since, is never overwritten. An account the team deleted (it is in
 * deleted_users) stays deleted.
 *
 * No password is kept in this file. A seeded account gets a random one that nobody knows, so its owner chooses theirs with
 * "Forgot password" (the code goes to the email above). To give the first admin a password you know, set SEED_ADMIN_EMAIL and
 * SEED_ADMIN_PASSWORD (plain text; it is hashed here) before running.
 */
const ADMIN = {
  id: "4d4aa3b5-f8d1-40f8-8715-181071a1c411",
  full_name: "Shyam Jagat Admin",
  email: "adminn@gmail.com",
  mobile: "9000000001",
  role: "admin",
  is_member: false,
  location: "Gurugram",
  avatar_url: "https://res.cloudinary.com/fmzynmqw/image/upload/v1795843879/ssj/x6ftdchc8cdrpezv3rwn.png",
  card_code: "F3NTSKW9",
  card_enabled: true,
  bio: "आस्था, भक्ति और सेवा का एक डिजिटल संगम। मंदिरों, भक्तों, कलाकारों और समाज को एक मंच पर जोड़ने की पहल। सनातन धर्म का संरक्षण, लाइव आरती, मंदिरों की जानकारी, आध्यात्मिक ज्ञान एवं जनकल्याण के लिए समर्पित। जय श्री श्याम।",
  social_links: {
    x: "https://www.x.com/",
    website: "https://www.shyamjagat.com/",
    youtube: "https://www.youtube.com/",
    facebook: "https://www.facebook.com/",
    linkedin: "https://www.linkedin.com/",
    instagram: "https://www.instagram.com/",
  },
  // Admins have no referral code (migration 076): they are not part of the website or the referral tree.
  referral_code: null,
  // The admin works only in the admin panel and is not a website member, so it has no membership number.
  member_no: null,
};

/** The main (master) account: the top of the referral tree. */
const MAIN_ACCOUNT = {
  id: "9760f63c-2636-4114-97b7-e6e9440a3e31",
  full_name: "Dr Puneet Aggarwal",
  email: "puneetgurugram@gmail.com",
  mobile: "9650188911",
  role: "devotee",
  is_member: true,
  location: null,
  avatar_url: null,
  card_code: null,
  card_enabled: false,
  bio: null,
  social_links: {},
  referral_code: "SJNHMTH6",
  // Member number one. As the main account he is shown everywhere as membership ID SJ-0001 (MAIN_DEVOTEE_ID).
  member_no: "1",
  isMain: true,
};

async function accountsToSeed() {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (Boolean(email) !== Boolean(password)) throw new Error("Set both SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD, or neither.");

  const hash = (text) => bcrypt.hash(text, Number(process.env.BCRYPT_ROUNDS ?? 12));
  const unknown = () => hash(randomBytes(32).toString("hex"));
  return [
    { ...ADMIN, ...(email && { email }), password_hash: password ? await hash(password) : await unknown() },
    { ...MAIN_ACCOUNT, password_hash: await unknown() },
  ];
}

/** Makes `userId` the top of the referral tree, unless a main account is already chosen. */
async function makeMainAccount(client, userId) {
  const { rowCount } = await client.query(
    `INSERT INTO app_settings (key, value) VALUES ('referral_rules', jsonb_build_object('rootUserId', $1::text))
     ON CONFLICT (key) DO UPDATE SET value = app_settings.value || jsonb_build_object('rootUserId', $1::text), updated_at = NOW()
       WHERE COALESCE(app_settings.value ->> 'rootUserId', '') = ''`,
    [userId],
  );
  console.log(rowCount ? `+ set ${MAIN_ACCOUNT.email} as the main account` : "- a main account is already chosen");
}

/** Whether this account was here and was deleted (moved to deleted_users, migration 078). */
async function wasDeleted(client, { id, email }) {
  const { rows: [table] } = await client.query(`SELECT to_regclass('public.deleted_users') IS NOT NULL AS ready`);
  if (!table.ready) return false;
  const { rowCount } = await client.query(`SELECT 1 FROM deleted_users WHERE id = $1::uuid OR lower(email) = lower($2) LIMIT 1`, [id, email]);
  return rowCount > 0;
}

/** Inserts each missing account, but never one that was deleted. `client` is a connected pg.Client (or Pool). */
export async function seedAccounts(client) {
  for (const a of await accountsToSeed()) {
    const deleted = await wasDeleted(client, a);
    const { rowCount } = await client.query(
      `INSERT INTO users (
         id, full_name, email, mobile, password_hash, role, is_member, is_verified, verified_at, is_blocked,
         location, avatar_url, card_code, card_enabled, bio, social_links, referral_code, member_no
       )
       SELECT $1::uuid, $2::varchar, $3::varchar, $4::varchar, $5::text, $6::varchar, $7::boolean, TRUE, NOW(), FALSE,
              $8, $9, $10, $11::boolean, $12, $13::jsonb, $14, $15
       WHERE NOT $16::boolean AND NOT EXISTS (
         SELECT 1 FROM users WHERE id = $1::uuid OR (lower(email) = lower($3::varchar) AND deleted_at IS NULL)
       )`,
      [
        a.id, a.full_name, a.email, a.mobile, a.password_hash, a.role, a.is_member,
        a.location, a.avatar_url, a.card_code, a.card_enabled, a.bio,
        JSON.stringify(a.social_links), a.referral_code, a.member_no, deleted,
      ],
    );
    console.log(rowCount ? `+ seeded ${a.role} ${a.email}` : `- ${a.email} ${deleted ? "is not added: it was deleted or already exists" : "already exists"}`);

    if (a.isMain) {
      const [live] = (await client.query(
        `SELECT id FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL LIMIT 1`, [a.email],
      )).rows;
      if (live) await makeMainAccount(client, live.id);
    }
  }

  // The seeded member numbers were set by hand: move the counter past them, or the next signup would reuse one.
  await client.query(
    `SELECT setval('member_no_seq', GREATEST((SELECT COALESCE(MAX(member_no), 0) FROM users) + 1,
                                             (SELECT last_value FROM member_no_seq)), false)`,
  );
}

/** Older name, kept for callers that still use it. */
export const seedAdmins = seedAccounts;

// Run directly: `npm run seed`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { env } = await import("../config/env.js");
  const client = new pg.Client(connectionOptions(env.databaseUrl));
  await client.connect();
  let code = 0;
  try {
    await seedAccounts(client);
  } catch (error) {
    console.error("Seeding failed:", error.message);
    code = 1;
  } finally {
    await client.end();
  }
  process.exit(code);
}
