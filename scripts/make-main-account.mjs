/**
 * Makes an account the main account at the top of the referral tree (the foundation's own, membership ID SJ-0001), and moves
 * everything the old main account held as the top of the tree over to it:
 *
 *   - the platform rewards and every other point the old main account earned (its ledger rows)
 *   - the people who joined with the old main account's code (they now sit under the new one)
 *   - the new account's own place in the tree: the top has no one above it, so its own "invited by" link is removed
 *     (the person who invited it keeps the points they earned for that)
 *   - the main account in the referral rules
 *
 * The old main account (the admin login) stays as it is, for running the admin panel.
 *
 *   node -r dotenv/config scripts/make-main-account.mjs --email someone@example.com            shows what would change
 *   node -r dotenv/config scripts/make-main-account.mjs --email someone@example.com --apply    makes the change
 *
 * All of it happens in one transaction: either everything moves or nothing does.
 */
import { sql } from "../src/config/database.js";
import { mainAccountId, readRules } from "../src/services/referrals.service.js";

const args = process.argv.slice(2);
const email = args[args.indexOf("--email") + 1];
const apply = args.includes("--apply");
if (!args.includes("--email") || !email) {
  console.error("Usage: node -r dotenv/config scripts/make-main-account.mjs --email <the new main account's email> [--apply]");
  process.exit(1);
}

const [target] = await sql(`SELECT id, full_name, email, role FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL`, [email]);
if (!target) {
  console.error(`No account with the email ${email}.`);
  process.exit(1);
}
const rules = await readRules();
const oldId = await mainAccountId(rules);
const [old] = oldId ? await sql(`SELECT id, full_name, email FROM users WHERE id = $1`, [oldId]) : [];

console.log(`New main account: ${target.full_name} <${target.email}> (${target.role})`);
console.log(`Old main account: ${old ? `${old.full_name} <${old.email}>` : "none"}`);
if (old?.id === target.id) {
  console.log("It is already the main account. Nothing to move.");
  process.exit(0);
}

const [upline] = await sql(
  `SELECT r.referrer_id, u.full_name FROM referrals r LEFT JOIN users u ON u.id = r.referrer_id WHERE r.referred_user_id = $1`,
  [target.id],
);
const [counts] = old
  ? await sql(
      `SELECT (SELECT COUNT(*) FROM referral_ledger WHERE user_id = $1 AND related_user_id IS DISTINCT FROM $2)::int AS ledger_rows,
              (SELECT COALESCE(SUM(points), 0) FROM referral_ledger WHERE user_id = $1 AND status = 'credited' AND related_user_id IS DISTINCT FROM $2)::int AS points,
              (SELECT COUNT(*) FROM referral_ledger WHERE user_id = $1 AND related_user_id = $2)::int AS about_target,
              (SELECT COUNT(*) FROM referrals WHERE referrer_id = $1 AND referred_user_id <> $2)::int AS invited`,
      [old.id, target.id],
    )
  : [{ ledger_rows: 0, points: 0, about_target: 0, invited: 0 }];

console.log("\nWhat moves:");
console.log(`  ${counts.ledger_rows} point entries (${counts.points} points) from the old main account to the new one`);
console.log(`  ${counts.about_target} entry for the new account's own joining (the top does not earn for itself): removed`);
console.log(`  ${counts.invited} people who joined with the old main account's code: now under the new one`);
console.log(`  the new account's own "invited by" link: ${upline ? `removed (was ${upline.full_name ?? upline.referrer_id}, who keeps their points)` : "none"}`);
console.log(`  main account in the referral rules: set to the new account (membership ID SJ-0001)`);

if (!apply) {
  console.log("\nNothing was changed. Run again with --apply to make the change.");
  process.exit(0);
}

const steps = [
  // the top of the tree has no one above it
  sql`DELETE FROM referrals WHERE referred_user_id = ${target.id}`,
  sql`UPDATE app_settings SET value = jsonb_set(value, '{rootUserId}', to_jsonb(${target.id}::text)), updated_at = NOW() WHERE key = 'referral_rules'`,
  sql`INSERT INTO app_settings (key, value, updated_at) SELECT 'referral_rules', jsonb_build_object('rootUserId', ${target.id}::text), NOW()
       WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'referral_rules')`,
];
if (old) {
  steps.push(
    sql`DELETE FROM referral_ledger WHERE user_id = ${old.id} AND related_user_id = ${target.id}`,
    sql`UPDATE referral_ledger SET user_id = ${target.id} WHERE user_id = ${old.id}`,
    sql`UPDATE referrals SET referrer_id = ${target.id} WHERE referrer_id = ${old.id} AND referred_user_id <> ${target.id}`,
  );
}
steps.push(
  sql`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail)
      VALUES (${old?.id ?? null}, 'referral.main_account', 'referral', ${target.id}, ${JSON.stringify({ from: old?.id ?? null, to: target.id, moved: counts })}::jsonb)`,
);
await sql.transaction(steps);

const [after] = await sql(`SELECT COALESCE(SUM(points), 0)::int AS points FROM referral_ledger WHERE user_id = $1 AND status = 'credited'`, [target.id]);
console.log(`\nDone. ${target.full_name} is the main account, with ${after.points} credited points.`);
process.exit(0);
