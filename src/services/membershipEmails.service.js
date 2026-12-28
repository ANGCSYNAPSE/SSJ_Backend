import { sql } from "../config/database.js";
import { sendMembershipIdChangedEmail } from "./mail.service.js";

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
  return { pending: (await readPending()).length };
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
