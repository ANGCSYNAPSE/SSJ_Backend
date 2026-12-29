import { sql } from "../config/database.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";
import { ApiError } from "../utils/ApiError.js";
import { missingColumn } from "./seva.service.js";
import { sendSevaScheduledEmail } from "./mail.service.js";

/**
 * When sevas are done. A devotee asks for a day and a time range when giving; nothing is refused, and many may ask for the
 * same time. The team sets the final day and time (moving requests to balance a day) and approves it, which tells them.
 */

/** The time ranges a devotee can choose from until the team makes its own (Admin → Sevas → Time slots). */
export const SEVA_SLOTS = ["06:00-09:00", "09:00-12:00", "12:00-15:00", "15:00-18:00", "18:00-21:00"];
const STARTER_LABELS = ["Early morning", "Morning", "Afternoon", "Evening", "Night"];
export const STARTER_SLOTS = SEVA_SLOTS.map((time, i) => ({ time, label: STARTER_LABELS[i], capacity: 0 }));

const SLOTS_KEY = "seva_slots";

/**
 * The team's time slots: { default: [...], <seva slug>: [...] }, each { time: "12:00-15:00", label, capacity } (capacity 0 =
 * no limit). A seva without its own list uses the default one; with nothing saved, the starter slots.
 */
export async function readSlots() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [SLOTS_KEY]).catch(() => []);
  const value = row?.value && typeof row.value === "object" ? row.value : {};
  return { default: STARTER_SLOTS, ...value };
}

export async function slotsFor(sevaType) {
  const all = await readSlots();
  return (sevaType && all[sevaType]) || all.default || STARTER_SLOTS;
}

/** Saves one seva's slots ("default" for every seva without its own). An empty list for a seva goes back to the default. */
export async function saveSlots(key, slots, adminId) {
  const all = await readSlots();
  const sorted = [...slots].sort((a, b) => a.time.localeCompare(b.time));
  if (key !== "default" && sorted.length === 0) delete all[key];
  else all[key] = sorted;
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [SLOTS_KEY, JSON.stringify(all), adminId],
  );
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'seva.slots', 'seva', NULL, $2::jsonb)`, [
    adminId,
    JSON.stringify({ seva: key, slots: sorted }),
  ]).catch(() => {});
  return readSlots();
}
export const TIME_RANGE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
export const rangeOk = (v) => TIME_RANGE.test(v) && v.slice(0, 5) < v.slice(6);

/** "12:00-15:00" → "12:00 pm – 3:00 pm". */
export function timeWords(range) {
  if (!range || range === "any") return "any time of the day";
  const part = (hhmm) => {
    const [h, m] = hhmm.split(":").map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
  };
  return `${part(range.slice(0, 5))} – ${part(range.slice(6))}`;
}

const dayWords = (iso) =>
  new Date(`${String(iso).slice(0, 10)}T12:00:00+05:30`).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric" });

export const isoDay = (value) => (value instanceof Date ? value.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : String(value).slice(0, 10));

/**
 * What is booked for one seva over some days, for the website: per day and time range, how many are set by the team and how
 * many are asked for. Only received (paid) sevas count; no names. Before migration 084, nothing is known yet.
 */
export async function bookedDays(sevaType, from, days) {
  let rows;
  try {
    rows = await sql(
      `SELECT COALESCE(CASE WHEN schedule_status = 'scheduled' THEN scheduled_date END, preferred_date) AS day,
              COALESCE(CASE WHEN schedule_status = 'scheduled' THEN scheduled_time END, preferred_time, 'any') AS time,
              (schedule_status = 'scheduled') AS confirmed,
              COUNT(*)::int AS n
         FROM donations
        WHERE seva_type = $1 AND status = 'paid'
          AND COALESCE(CASE WHEN schedule_status = 'scheduled' THEN scheduled_date END, preferred_date) BETWEEN $2::date AND $2::date + ($3::int - 1)
        GROUP BY 1, 2, 3`,
      [sevaType, from, days],
    );
  } catch (error) {
    if (missingColumn(error)) return [];
    throw error;
  }
  const byDay = new Map();
  for (const r of rows) {
    const day = isoDay(r.day);
    const entry = byDay.get(day) ?? { date: day, confirmed: 0, requested: 0, times: {} };
    const slot = entry.times[r.time] ?? { confirmed: 0, requested: 0 };
    if (r.confirmed) {
      slot.confirmed += r.n;
      entry.confirmed += r.n;
    } else {
      slot.requested += r.n;
      entry.requested += r.n;
    }
    entry.times[r.time] = slot;
    byDay.set(day, entry);
  }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The team sets the day and time of a seva and approves it. The devotee is told in their account (when it has one) and by
 * email (when there is one). Setting it again moves it, and tells them again.
 */
export async function scheduleSeva(id, { date, time, note }, adminId) {
  let row;
  try {
    [row] = await sql(
      `UPDATE donations
          SET scheduled_date = $2, scheduled_time = $3, schedule_note = $4, schedule_status = 'scheduled', scheduled_at = NOW(), updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [id, date, time, note ?? null],
    );
  } catch (error) {
    if (missingColumn(error)) throw ApiError.serviceUnavailable("The database needs its update first: run `npm run migrate` on the backend.");
    throw error;
  }
  if (!row) throw ApiError.notFound("Seva not found.");
  const seva = rowToEntity(row);
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'seva.schedule', 'donation', $2, $3::jsonb)`, [
    adminId,
    id,
    JSON.stringify({ date, time, preferredDate: seva.preferredDate ? isoDay(seva.preferredDate) : null, preferredTime: seva.preferredTime ?? null }),
  ]).catch(() => {});

  const when = `${dayWords(date)}, ${timeWords(time)}`;
  const told = { account: false, email: false };
  if (seva.userId) {
    await NotificationModel.notify(seva.userId, {
      kind: "success",
      category: "seva",
      title: "Your seva is scheduled 🙏",
      message: `Your ${seva.cause} will be done on ${when}.${note ? ` ${note}` : ""}`,
      link: "/profile#payments",
      dedupeKey: `seva-schedule-${id}-${date}-${time}`,
    })
      .then(() => (told.account = true))
      .catch(() => {});
  }
  if (seva.email) {
    await sendSevaScheduledEmail({ to: seva.email, donorName: seva.donorName, cause: seva.cause, when, note })
      .then(() => (told.email = true))
      .catch((error) => console.error("[seva] schedule email not sent:", error.message));
  }
  return { seva, told };
}

/** A seva's day for the devotee's own list: the team's once scheduled, else what they asked for (null when no day). */
export function sevaDayOf(d) {
  const scheduled = d.scheduleStatus === "scheduled" && d.scheduledDate;
  const date = scheduled ? d.scheduledDate : d.preferredDate;
  if (!date) return null;
  return { date: isoDay(date), time: (scheduled ? d.scheduledTime : d.preferredTime) ?? "any", scheduled: Boolean(scheduled), note: scheduled ? (d.scheduleNote ?? null) : null };
}
