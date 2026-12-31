import { createHash } from "node:crypto";
import { sql } from "../config/database.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";
import { ApiError } from "../utils/ApiError.js";
import { missingColumn, publicSeva } from "./seva.service.js";
import { sendSevaScheduledEmail } from "./mail.service.js";

/**
 * Confirmed appointments occupy their time windows. Requests await confirmation by the team.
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

/** Public calendar entries. Keep each series together in the feed, including non-consecutive approved dates. */
export async function publicCalendar(from, days, confirmedOnly = false) {
  const until = days ? new Date(Date.parse(from) + (days - 1) * 86400000).toISOString().slice(0, 10) : null;
  const [activities, donations] = await Promise.all([
    sql(`SELECT title, seva_by, recurrence,
                to_char(starts_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS first,
                to_char(coalesce(ends_at, starts_at) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS last,
                to_char(starts_at AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS start_time,
                to_char(ends_at AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS end_time
           FROM seva_activities
          WHERE status IN ('open', 'closed')
            AND coalesce(ends_at, starts_at) >= ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')
            AND ($2::date IS NULL OR starts_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'))`, [from, until]),
    sql(`SELECT seva_type, cause, anonymous, donor_name, public_name, public_title, public_wish, message,
                schedule_status, preferred_time, scheduled_time, preferred_dates, scheduled_dates,
                preferred_date::text, scheduled_date::text
           FROM donations
          WHERE status = 'paid' AND seva_type IS NOT NULL
            AND (CASE WHEN $3::boolean THEN schedule_status = 'scheduled' ELSE show_on_site END)
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(
                CASE WHEN schedule_status = 'scheduled' AND scheduled_dates <> '[]'::jsonb THEN scheduled_dates
                     WHEN schedule_status = 'scheduled' AND scheduled_date IS NOT NULL THEN jsonb_build_array(scheduled_date)
                     WHEN preferred_dates <> '[]'::jsonb THEN preferred_dates
                     ELSE jsonb_build_array(preferred_date) END
              ) AS dates(day)
              WHERE day::date >= $1::date AND ($2::date IS NULL OR day::date <= $2::date)
            )`, [from, until, confirmedOnly]),
  ]);
  const entries = activities.map((a) => ({
    title: a.title, by: a.seva_by, first: a.first, last: a.last, confirmed: true,
    time: a.recurrence?.time || [a.start_time, a.end_time].filter(Boolean).join("-"),
    daily: Boolean(a.recurrence),
  }));
  for (const row of donations) {
    const donation = rowToEntity(row);
    const schedule = sevaDayOf(donation);
    const dates = schedule?.dates.filter((date) => date >= from && (!until || date <= until)).sort();
    if (!dates?.length) continue;
    const display = confirmedOnly ? {} : publicSeva(donation);
    entries.push({
      title: donation.anonymous ? donation.sevaType.replaceAll("-", " ") : display.title || display.wish || display.cause,
      by: display.name, first: dates[0], last: dates.at(-1), dates,
      confirmed: schedule.scheduled, time: schedule.time, daily: true,
    });
  }
  return entries.sort((a, b) => a.first.localeCompare(b.first) || a.time.localeCompare(b.time));
}

/** Check every requested day against confirmed activity and donation windows, including private bookings. */
export async function assertSevaAvailability(dates, time) {
  if (!dates.length) return;
  const days = [...dates].sort();
  const span = (Date.parse(days.at(-1)) - Date.parse(days[0])) / 86400000 + 1;
  const bookings = await publicCalendar(days[0], span, true);
  for (const day of days) {
    if (bookings.some((entry) => overlapsBooking(entry, day, time))) {
      const window = time && time !== "any" ? ` (${timeWords(time)} IST)` : "";
      throw ApiError.conflict(`Your seva time${window} overlaps a booking on ${dayWords(day)}. Please choose another time or date.`);
    }
  }
}

export function overlapsBooking(entry, day, time) {
  if (day < entry.first || day > entry.last || (entry.dates && !entry.dates.includes(day))) return false;
  if (!time || time === "any" || entry.time === "any") return true;
  const [start, end] = time.split("-");
  const [bookedStart, bookedEnd] = entry.time.split("-");
  if (!bookedStart) return true;
  if (!bookedEnd) return start <= bookedStart && bookedStart < end;
  const from = entry.daily || day === entry.first ? bookedStart : "00:00";
  const until = entry.daily || day === entry.last ? bookedEnd : "24:00";
  return start < until && from < end && from < until;
}

/**
 * What is booked for one seva over some days, for the website: per day and time range, how many are set by the team and how
 * many are asked for. Only received (paid) sevas count; no names. Before migration 084, nothing is known yet.
 */
export async function bookedDays(sevaType, from, days) {
  const [donations, activities] = await Promise.all([
    sql(
      `WITH donations_days AS (
         SELECT d.schedule_status, d.scheduled_time, d.preferred_time,
                CASE
                  WHEN d.schedule_status = 'scheduled' AND to_jsonb(d)->'scheduled_dates' <> '[]'::jsonb THEN to_jsonb(d)->'scheduled_dates'
                  WHEN d.schedule_status = 'scheduled' AND d.scheduled_date IS NOT NULL THEN jsonb_build_array(d.scheduled_date::text)
                  WHEN to_jsonb(d)->'preferred_dates' <> '[]'::jsonb THEN to_jsonb(d)->'preferred_dates'
                  WHEN d.preferred_date IS NOT NULL THEN jsonb_build_array(d.preferred_date::text)
                  ELSE '[]'::jsonb
                END AS request_days
           FROM donations d
          WHERE d.seva_type = $1 AND d.status = 'paid'
       )
       SELECT requested.day::date AS day,
              COALESCE(CASE WHEN schedule_status = 'scheduled' THEN scheduled_time END, preferred_time, 'any') AS time,
              (schedule_status = 'scheduled') AS confirmed,
              COUNT(*)::int AS n
         FROM donations_days d
         CROSS JOIN LATERAL jsonb_array_elements_text(d.request_days) AS requested(day)
        WHERE requested.day::date BETWEEN $2::date AND $2::date + ($3::int - 1)
        GROUP BY requested.day::date, time, confirmed`,
      [sevaType, from, days],
    ).catch((error) => {
      if (missingColumn(error)) return [];
      throw error;
    }),
    recurringBookings(sevaType, from, days),
  ]);
  const byDay = new Map();
  for (const r of [...donations, ...activities]) {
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

/** An open or closed series reserves its daily time window. Drafts and cancellations are excluded. */
function recurringBookings(sevaType, from, days) {
  return sql(
    `WITH series AS (
       SELECT (starts_at AT TIME ZONE 'Asia/Kolkata')::date AS first_day,
              recurrence->>'time' AS time,
              (recurrence->>'occurrences')::int AS occurrences
         FROM seva_activities
        WHERE category = $1 AND status IN ('open', 'closed') AND recurrence->>'frequency' = 'daily'
     )
     SELECT (first_day + offsets.day) AS day, time, TRUE AS confirmed, COUNT(*)::int AS n
       FROM series
       CROSS JOIN LATERAL generate_series(
         GREATEST(0, $2::date - first_day),
         LEAST(occurrences - 1, $2::date + ($3::int - 1) - first_day)
       ) AS offsets(day)
      GROUP BY first_day + offsets.day, time`,
    [sevaType, from, days],
  ).catch((error) => {
    if (missingColumn(error) || error?.code === "42P01") return [];
    throw error;
  });
}

/**
 * The team sets the day and time of a seva and approves it. The devotee is told in their account (when it has one) and by
 * email (when there is one). Setting it again moves it, and tells them again.
 */
export async function scheduleSeva(id, { date, dates: requestedDates, time, note }, adminId) {
  const dates = [...new Set(requestedDates ?? (date ? [date] : []))].sort();
  const firstDate = dates[0];
  if (!firstDate) throw ApiError.badRequest("Choose at least one day.");
  let row;
  try {
    [row] = await sql(
      `UPDATE donations
          SET scheduled_date = $2, scheduled_dates = $3::jsonb, scheduled_time = $4, schedule_note = $5, schedule_status = 'scheduled', scheduled_at = NOW(), updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [id, firstDate, JSON.stringify(dates), time, note ?? null],
    );
  } catch (error) {
    if (!missingColumn(error)) throw error;
    if (dates.length > 1) throw ApiError.serviceUnavailable("The database needs its update first: run npm run migrate on the backend.");
    try {
      [row] = await sql(
        `UPDATE donations
            SET scheduled_date = $2, scheduled_time = $3, schedule_note = $4, schedule_status = 'scheduled', scheduled_at = NOW(), updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [id, firstDate, time, note ?? null],
      );
    } catch (legacyError) {
      if (missingColumn(legacyError)) throw ApiError.serviceUnavailable("The database needs its update first: run npm run migrate on the backend.");
      throw legacyError;
    }
  }
  if (!row) throw ApiError.notFound("Seva not found.");
  const seva = rowToEntity(row);
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'seva.schedule', 'donation', $2, $3::jsonb)`, [
    adminId,
    id,
    JSON.stringify({ dates, time, preferredDates: seva.preferredDates ?? [], preferredTime: seva.preferredTime ?? null }),
  ]).catch(() => {});

  const when =
    dates.length === 1
      ? `${dayWords(firstDate)}, ${timeWords(time)}`
      : dates.length === (Date.parse(dates.at(-1)) - Date.parse(firstDate)) / 86400000 + 1
        ? `every day from ${dayWords(firstDate)} to ${dayWords(dates.at(-1))} (${dates.length} days), ${timeWords(time)} IST`
        : `the following dates at ${timeWords(time)} IST: ${dates.map(dayWords).join("; ")}`;
  const told = { account: false, email: false };
  if (seva.userId) {
    await NotificationModel.notify(seva.userId, {
      kind: "success",
      category: "seva",
      title: "Your seva is scheduled 🙏",
      message: `Your ${seva.cause} will be done on ${when}.${note ? ` ${note}` : ""}`,
      link: "/profile#payments",
      dedupeKey: `seva-schedule-${id}-${createHash("sha256").update(JSON.stringify([dates, time])).digest("hex")}`,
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
  const dates = scheduled
    ? d.scheduledDates?.length ? d.scheduledDates : [d.scheduledDate]
    : d.preferredDates?.length ? d.preferredDates : d.preferredDate ? [d.preferredDate] : [];
  const date = dates[0];
  if (!date) return null;
  return { date: isoDay(date), dates: dates.map(isoDay), time: (scheduled ? d.scheduledTime : d.preferredTime) ?? "any", scheduled: Boolean(scheduled), note: scheduled ? (d.scheduleNote ?? null) : null };
}
