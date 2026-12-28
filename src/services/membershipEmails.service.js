import { sql } from "../config/database.js";
import { sendMembershipIdChangedEmail } from "./mail.service.js";
import { NotificationModel } from "../models/notification.model.js";
import { mainAccountIdNow, membershipIdOf } from "./referrals.service.js";

/**
 * Emails still owed to members whose membership ID was renumbered: { people: [{ id, oldId, newId }] } in app_settings.
 * The admin sends them with one button; whoever got theirs leaves the list, so pressing it again never emails anyone twice.
 */
const KEY = "pending_membership_id_emails";

async function readPending() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
  return Array.isArray(row?.value?.people) ? row.value.people : [];
}

async function savePending(people, by) {
  if (people.length === 0) {
    await sql(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
    return;
  }
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [KEY, JSON.stringify({ people }), by ?? null],
  );
}

/** How many emails are still to be sent. */
export async function pendingMembershipEmails() {
  const [pending, untold] = await Promise.all([readPending(), untoldMembershipIds().catch(() => 0)]);
  return { pending: pending.length, untold };
}

/** Emails sent per request, so one request stays well inside the server's time limit. The admin's page asks again until none are left. */
const BATCH = 5;

/**
 * Sends the next few emails still owed, one at a time. Returns how many went, how many failed (they stay on the list for another
 * try), and how many are left.
 */
export async function sendPendingMembershipEmails(adminId) {
  const all = await readPending();
  if (all.length === 0) return { sent: 0, failed: 0, pending: 0 };
  const people = all.slice(0, BATCH);
  const later = all.slice(BATCH);
  const users = await sql(`SELECT id, full_name, email FROM users WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, [people.map((p) => p.id)]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const left = [];
  let sent = 0;
  let failed = 0;
  for (const p of people) {
    const user = byId.get(p.id);
    // an account deleted since, or one with no email: nothing to send
    if (!user?.email) continue;
    try {
      await sendMembershipIdChangedEmail({ to: user.email, fullName: user.full_name, oldId: p.oldId, newId: p.newId });
      sent += 1;
    } catch {
      failed += 1;
      left.push(p);
    }
  }
  // the failed ones go to the back, so one bad address cannot hold up everyone after it
  await savePending([...later, ...left], adminId);
  return { sent, failed, pending: later.length + left.length };
}

/** Who has already been put on the list by "Tell everyone" (so pressing it again never emails or notifies them twice). */
const TOLD_KEY = "membership_id_notice_told";

/**
 * "Your membership ID has been updated, download your new card", to everyone with a membership ID: a notification now (once
 * per person), and an email each put on the list the existing "Send emails" button works through. Returns how many were
 * notified and how many emails were added; people told before are skipped.
 */
export async function tellEveryoneMembershipId(adminId) {
  const [toldRow] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [TOLD_KEY]);
  const told = new Set(Array.isArray(toldRow?.value?.ids) ? toldRow.value.ids : []);
  const mainId = await mainAccountIdNow();
  const users = await sql(
    `SELECT id, member_no, created_at FROM users
      WHERE deleted_at IS NULL AND role <> 'admin' AND is_blocked = FALSE AND member_no IS NOT NULL`,
  );
  const people = users
    .filter((u) => !told.has(u.id))
    .map((u) => ({ id: u.id, oldId: null, newId: membershipIdOf(u, mainId) }))
    .filter((p) => p.newId);
  if (people.length === 0) return { notified: 0, queued: 0, pending: (await readPending()).length };

  const notified = await NotificationModel.createMany({
    userIds: people.map((p) => p.id),
    kind: "success",
    category: "announcement",
    title: "Your membership ID has been updated",
    message: "Your new membership card is ready. Download it from your profile.",
    link: "/profile#my-card",
    createdBy: adminId,
    dedupeKey: "membership-id-updated",
  });
  // add the emails, keeping anyone already waiting for one (with their old ID) as they are
  const pending = await readPending();
  const waiting = new Set(pending.map((p) => p.id));
  const added = people.filter((p) => !waiting.has(p.id));
  await savePending([...pending, ...added], adminId);
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [TOLD_KEY, JSON.stringify({ ids: [...told, ...people.map((p) => p.id)] }), adminId ?? null],
  );
  return { notified, queued: added.length, pending: pending.length + added.length };
}

/** How many people have a membership ID and have not been told yet by "Tell everyone". */
export async function untoldMembershipIds() {
  const [toldRow] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [TOLD_KEY]);
  const told = Array.isArray(toldRow?.value?.ids) ? toldRow.value.ids : [];
  const [row] = await sql(
    `SELECT COUNT(*)::int AS n FROM users
      WHERE deleted_at IS NULL AND role <> 'admin' AND is_blocked = FALSE AND member_no IS NOT NULL AND NOT (id = ANY($1::uuid[]))`,
    [told],
  );
  return row.n;
}
