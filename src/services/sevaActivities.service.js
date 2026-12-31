import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";
import { issueFor, revoke as revokeCertificate } from "./certificates.service.js";

/**
 * Seva activities (migration 063): time given to seva, as opposed to seva donations (money, donations table).
 *
 * The team announces an activity and people join it, or a person reports seva they did on their own. Only the team's
 * verification makes a seva count: then its points go into the points ledger (kind "seva", one row per seva, so nothing
 * pays twice) and, where it gives one, a Seva Participation certificate is issued. Undoing a verification reverses the
 * points and revokes the certificate; the record of both stays.
 */

const NEEDS_UPDATE = "The database needs its update first: run `npm run migrate` on the backend.";
const missingSchema = (error) => error?.code === "42703" || error?.code === "42P01";
const entity = (row) => rowToEntity(row);
const PLACE_TAKEN = ["joined", "reported", "verified"];

async function guarded(work) {
  try {
    return await work();
  } catch (error) {
    if (missingSchema(error)) throw new ApiError(503, NEEDS_UPDATE);
    throw error;
  }
}

async function audit(actorId, action, entityName, entityId, detail = {}) {
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5::jsonb)`, [
    actorId ?? null,
    action,
    entityName,
    entityId ?? null,
    JSON.stringify(detail),
  ]).catch((error) => {
    if (!missingSchema(error)) console.error("[audit]", error.message);
  });
}

const step = (by, action, extra = {}) => JSON.stringify([{ at: new Date().toISOString(), by, action, ...extra }]);
const tell = (userId, note) => NotificationModel.notify(userId, { category: "system", ...note }).catch((error) => console.error("[seva notify]", error.message));

/* ───────── Activities ───────── */

const ACTIVITY = `
  SELECT a.*,
         (SELECT COUNT(*)::int FROM seva_participations p WHERE p.activity_id = a.id AND p.status IN ('joined', 'reported', 'verified')) AS taken,
         (SELECT COUNT(*)::int FROM seva_participations p WHERE p.activity_id = a.id AND p.status = 'verified') AS verified
    FROM seva_activities a`;

/** When an activity can no longer be joined: once it has ended (or, without an end, the day after it starts). */
const closesAt = (a) => new Date(a.ends_at ?? new Date(new Date(a.starts_at).getTime() + 24 * 3600 * 1000));

const shaped = (row) => {
  const a = entity(row);
  const over = closesAt(row) < new Date();
  return { ...a, phase: a.status === "cancelled" ? "cancelled" : over ? "ended" : new Date(row.starts_at) <= new Date() ? "live" : "upcoming", full: a.capacity != null && a.taken >= a.capacity };
};

export function listActivities({ scope = "all" } = {}) {
  return guarded(async () => {
    const where = scope === "public" ? `WHERE a.status = 'open' AND COALESCE(a.ends_at, a.starts_at + INTERVAL '1 day') >= NOW()` : "";
    const rows = await sql(`${ACTIVITY} ${where} ORDER BY a.starts_at ${scope === "public" ? "ASC" : "DESC"} LIMIT 500`);
    return rows.map(shaped);
  });
}

export async function findActivity(id) {
  const [row] = await sql(`${ACTIVITY} WHERE a.id = $1`, [id]);
  return row ? shaped(row) : null;
}

const COLUMNS = {
  title: "title",
  category: "category",
  description: "description",
  location: "location",
  city: "city",
  startsAt: "starts_at",
  endsAt: "ends_at",
  capacity: "capacity",
  points: "points",
  givesCertificate: "gives_certificate",
  imageUrl: "image_url",
  contact: "contact",
  sevaBy: "seva_by",
  status: "status",
  recurrence: "recurrence",
};

const indiaDay = (value) => new Date(new Date(value).getTime() + 330 * 60000).toISOString().slice(0, 10);
const addCalendarDays = (day, count) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
};
const atIndiaTime = (day, time) => new Date(`${day}T${time}:00+05:30`).toISOString();

function activityValues(input, before) {
  const values = { ...input };
  const recurrence = input.recurrence === undefined ? before?.recurrence : input.recurrence;
  if (!recurrence) {
    if (input.recurrence === null && before?.recurrence && input.endsAt === undefined) values.endsAt = null;
    return values;
  }
  if (input.recurrence === undefined && input.startsAt === undefined && input.endsAt === undefined) return values;
  const startsAt = input.startsAt ?? before.startsAt;
  const day = indiaDay(startsAt);
  const [startTime, endTime] = recurrence.time.split("-");
  values.recurrence = recurrence;
  values.startsAt = atIndiaTime(day, startTime);
  values.endsAt = atIndiaTime(addCalendarDays(day, recurrence.occurrences - 1), endTime);
  return values;
}

/**
 * Adds or changes an activity. `announce` tells people about a newly opened one: "volunteers" (approved volunteers),
 * "everyone" (every account) or "none". People who joined are told when it is cancelled or its date moves.
 */
export function saveActivity(id, input, adminId) {
  return guarded(async () => {
    const before = id ? await findActivity(id) : null;
    if (id && !before) throw ApiError.notFound("Seva activity not found.");
    input = activityValues(input, before);
    const dbValue = (key) => key === "recurrence" && input[key] ? JSON.stringify(input[key]) : input[key];
    const fields = Object.entries(COLUMNS).filter(([key]) => input[key] !== undefined);
    let row;
    if (before) {
      if (!fields.length) return before;
      [row] = await sql(`UPDATE seva_activities SET ${fields.map(([, c], i) => `${c} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING *`, [id, ...fields.map(([key]) => dbValue(key))]);
    } else {
      [row] = await sql(
        `INSERT INTO seva_activities (${[...fields.map(([, c]) => c), "created_by"].join(", ")}) VALUES (${[...fields.map((_, i) => `$${i + 1}`), `$${fields.length + 1}`].join(", ")}) RETURNING *`,
        [...fields.map(([key]) => dbValue(key)), adminId],
      );
    }
    const after = await findActivity(row.id);
    await audit(adminId, before ? "seva.activity.update" : "seva.activity.create", "seva_activity", row.id, { title: after.title, status: after.status });

    const joined = before ? await sql(`SELECT id, user_id FROM seva_participations WHERE activity_id = $1 AND status = 'joined'`, [row.id]) : [];
    if (before && after.status === "cancelled" && before.status !== "cancelled") {
      await sql(`UPDATE seva_participations SET status = 'cancelled', history = history || $2::jsonb WHERE activity_id = $1 AND status = 'joined'`, [row.id, step(adminId, "activity cancelled")]);
      for (const p of joined)
        await tell(p.user_id, { kind: "warning", title: `Seva cancelled: ${after.title}`, message: "This seva activity has been cancelled. We are sorry for any trouble.", link: "/profile#seva", dedupeKey: `seva-cancelled:${p.id}` });
    } else if (before && (
      String(before.startsAt) !== String(after.startsAt) ||
      ((before.recurrence || after.recurrence) && String(before.endsAt) !== String(after.endsAt))
    )) {
      for (const p of joined)
        await tell(p.user_id, { kind: "info", title: `New date: ${after.title}`, message: `The seva you joined now starts on ${new Date(after.startsAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" })}.`, link: "/profile#seva", dedupeKey: `seva-moved:${p.id}:${new Date(after.startsAt).toISOString()}:${after.endsAt ? new Date(after.endsAt).toISOString() : ""}` });
    }

    const opened = after.status === "open" && (!before || before.status !== "open");
    if (opened && input.announce && input.announce !== "none") {
      const audience =
        input.announce === "volunteers"
          ? await sql(`SELECT user_id AS id FROM volunteers WHERE status = 'approved'`)
          : await sql(`SELECT id FROM users WHERE deleted_at IS NULL AND COALESCE(is_blocked, FALSE) = FALSE`);
      if (audience.length)
        await NotificationModel.createMany({
          userIds: audience.map((u) => u.id),
          kind: "info",
          category: "system",
          title: `New seva: ${after.title}`,
          message: `${after.location || after.city || "Join us"} · ${new Date(after.startsAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}. Join and offer your seva.`,
          link: "/profile#seva",
          createdBy: adminId,
          dedupeKey: `seva-open:${after.id}`,
          data: { type: "seva_invite", activityId: after.id },
        }).catch((error) => console.error("[seva announce]", error.message));
    }
    return after;
  });
}

/** Deletes an activity nobody joined; one with people in it is cancelled instead, so their record stays. */
export function deleteActivity(id, adminId) {
  return guarded(async () => {
    const a = await findActivity(id);
    if (!a) throw ApiError.notFound("Seva activity not found.");
    const [used] = await sql(`SELECT 1 FROM seva_participations WHERE activity_id = $1 LIMIT 1`, [id]);
    if (used) {
      await saveActivity(id, { status: "cancelled" }, adminId);
      return { deleted: false, message: "People had joined it, so it was cancelled instead of deleted." };
    }
    await sql(`DELETE FROM seva_activities WHERE id = $1`, [id]);
    await audit(adminId, "seva.activity.delete", "seva_activity", id, { title: a.title });
    return { deleted: true, message: "Seva activity deleted." };
  });
}

/* ───────── Taking part ───────── */

/** The date of a moment in India (a seva done late in the evening belongs to that day). */
const indianDate = (value) => new Date(new Date(value).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

export function join(userId, activityId, note) {
  return guarded(async () => {
    const a = await findActivity(activityId);
    if (!a || a.status === "draft") throw ApiError.notFound("Seva activity not found.");
    if (a.status !== "open" || a.phase === "ended" || a.phase === "cancelled") throw ApiError.badRequest("This seva is no longer taking people.");
    if (a.full) throw ApiError.badRequest("This seva is full.");
    const [row] = await sql(
      `INSERT INTO seva_participations (user_id, activity_id, title, category, location, seva_date, description, status, history)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'joined', $8::jsonb)
       ON CONFLICT (activity_id, user_id) WHERE activity_id IS NOT NULL AND status <> 'cancelled' DO NOTHING RETURNING *`,
      [userId, a.id, a.title, a.category, [a.location, a.city].filter(Boolean).join(", ") || null, indianDate(a.startsAt), note ?? null, step(userId, "joined")],
    );
    if (!row) throw ApiError.conflict("You have already joined this seva.");
    return entity(row);
  });
}

/** Seva done on one's own: it waits for the team to verify it. */
export function report(userId, input) {
  return guarded(async () => {
    const [row] = await sql(
      `INSERT INTO seva_participations (user_id, title, category, location, seva_date, hours, description, photos, status, history)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'reported', $9::jsonb) RETURNING *`,
      [userId, input.title, input.category, input.location ?? null, input.sevaDate, input.hours ?? null, input.description ?? null, JSON.stringify(input.photos ?? []), step(userId, "reported")],
    );
    return entity(row);
  });
}

/** Withdraws from a seva (or a report) before the team has verified it. */
export function cancel(userId, id) {
  return guarded(async () => {
    const [row] = await sql(
      `UPDATE seva_participations SET status = 'cancelled', history = history || $3::jsonb WHERE id = $1 AND user_id = $2 AND status IN ('joined', 'reported') RETURNING *`,
      [id, userId, step(userId, "cancelled")],
    );
    if (!row) throw ApiError.badRequest("Only a seva not yet verified can be withdrawn.");
    return entity(row);
  });
}

const PARTICIPATION = `
  SELECT p.*, p.seva_date::text AS seva_date, u.full_name, u.mobile, u.email, c.number AS certificate_number, c.status AS certificate_status,
         a.starts_at AS activity_starts_at, a.status AS activity_status
    FROM seva_participations p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN certificates c ON c.id = p.certificate_id
    LEFT JOIN seva_activities a ON a.id = p.activity_id`;

/** A person's seva: what they did and joined, and the totals that count (verified only). */
export async function mine(userId) {
  try {
    const rows = await sql(`${PARTICIPATION} WHERE p.user_id = $1 ORDER BY p.seva_date DESC, p.created_at DESC`, [userId]);
    const items = rows.map((r) => {
      const { mobile: _m, email: _e, fullName: _f, history: _h, ...rest } = entity(r);
      return rest;
    });
    const verified = items.filter((p) => p.status === "verified");
    return {
      items,
      totals: {
        verified: verified.length,
        waiting: items.filter((p) => p.status === "reported" || p.status === "joined").length,
        hours: verified.reduce((s, p) => s + Number(p.hours ?? 0), 0),
        points: verified.reduce((s, p) => s + p.points, 0),
      },
    };
  } catch (error) {
    if (missingSchema(error)) return { items: [], totals: { verified: 0, waiting: 0, hours: 0, points: 0 } };
    throw error;
  }
}

export function listParticipations({ status, activityId, q, limit = 100, offset = 0 } = {}) {
  return guarded(async () => {
    const where = [];
    const params = [];
    if (status === "waiting") where.push(`p.status IN ('joined', 'reported')`);
    else if (status) where.push(`p.status = $${params.push(status)}`);
    if (activityId) where.push(`p.activity_id = $${params.push(activityId)}`);
    if (q) where.push(`(u.full_name ILIKE $${params.push(`%${q}%`)} OR u.mobile ILIKE $${params.length} OR p.title ILIKE $${params.length})`);
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [rows, [count]] = await Promise.all([
      sql(`${PARTICIPATION} ${filter} ORDER BY p.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
      sql(`SELECT COUNT(*)::int AS total FROM seva_participations p JOIN users u ON u.id = p.user_id ${filter}`, params),
    ]);
    return { items: rows.map(entity), total: count.total };
  });
}

/* ───────── Verifying ───────── */

/**
 * Verifies seva. Points: the number given, else the activity's (a seva reported on one's own earns what the team gives).
 * A certificate: as the activity says, or as the team chooses for a reported one.
 */
export function verify(ids, { points, certificate, note } = {}, adminId) {
  return guarded(async () => {
    const rows = await sql(
      `SELECT p.*, p.seva_date::text AS seva_day, a.points AS activity_points, a.gives_certificate FROM seva_participations p LEFT JOIN seva_activities a ON a.id = p.activity_id
        WHERE p.id = ANY($1::uuid[]) AND p.status IN ('joined', 'reported', 'not_verified')`,
      [ids],
    );
    let done = 0;
    for (const p of rows) {
      const earned = points ?? (p.activity_id ? (p.activity_points ?? 0) : 0);
      const [updated] = await sql(
        `UPDATE seva_participations SET status = 'verified', points = $2, admin_note = COALESCE($3, admin_note), verified_by = $4, verified_at = NOW(), history = history || $5::jsonb
          WHERE id = $1 AND status IN ('joined', 'reported', 'not_verified') RETURNING *`,
        [p.id, earned, note ?? null, adminId, step(adminId, "verified", { points: earned })],
      );
      if (!updated) continue;
      done += 1;
      if (earned > 0) {
        // one ledger row per seva: verified again after an undo, the same row counts again
        await sql(
          `INSERT INTO referral_ledger (user_id, kind, points, reason, credit_key, admin_id) VALUES ($1, 'seva', $2, $3, $4, $5)
           ON CONFLICT (credit_key) DO UPDATE SET status = 'credited', points = EXCLUDED.points, reason = EXCLUDED.reason, admin_id = EXCLUDED.admin_id,
                  reversed_by = NULL, reversed_at = NULL, reversed_reason = NULL`,
          [p.user_id, earned, `Seva: ${p.title}`.slice(0, 500), `seva:${p.id}`, adminId],
        );
      }
      // the team's choice when given; else the activity's; a seva reported on one's own gives none unless the team says so
      const gives = certificate ?? (p.activity_id ? p.gives_certificate !== false : false);
      let made = null;
      if (gives) {
        made = await issueFor({
          userId: p.user_id,
          typeKey: "seva_participation",
          title: p.title,
          detail: { date: p.seva_day, place: p.location, participationId: p.id },
          actorId: adminId,
        });
        if (made) await sql(`UPDATE seva_participations SET certificate_id = $2 WHERE id = $1`, [p.id, made.id]);
      }
      await tell(p.user_id, {
        kind: "success",
        title: "Your seva is verified",
        message: `${p.title}${earned ? `: ${earned} points added` : ""}${made && made.status === "issued" ? ", and your certificate is ready" : ""}. Jai Shri Shyam!`,
        link: made?.status === "issued" ? `/certificates/${made.number}` : "/profile#seva",
        dedupeKey: `seva-verified:${p.id}:${Date.now()}`,
        ...(made?.status === "issued" ? { data: { type: "certificate", number: made.number } } : {}),
      });
    }
    await audit(adminId, "seva.verify", "seva_participation", null, { ids: rows.map((r) => r.id), verified: done, points: points ?? null });
    return { verified: done };
  });
}

/** The team could not confirm a seva (it did not happen, or not as reported). The person is told why. */
export function reject(id, note, adminId) {
  return guarded(async () => {
    const [row] = await sql(
      `UPDATE seva_participations SET status = 'not_verified', admin_note = $2, verified_by = $3, verified_at = NOW(), history = history || $4::jsonb
        WHERE id = $1 AND status IN ('joined', 'reported') RETURNING *`,
      [id, note, adminId, step(adminId, "not verified", { note })],
    );
    if (!row) throw ApiError.notFound("No seva waiting for verification has this id.");
    await audit(adminId, "seva.reject", "seva_participation", id, { note });
    await tell(row.user_id, { kind: "warning", title: "Seva not verified", message: `${row.title}: ${note}`, link: "/profile#seva", dedupeKey: `seva-rejected:${id}:${Date.now()}` });
    return entity(row);
  });
}

/** Takes back a verification made by mistake: its points are reversed and its certificate revoked, all on record. */
export function undo(id, reason, adminId) {
  return guarded(async () => {
    const [row] = await sql(
      `UPDATE seva_participations SET status = 'not_verified', admin_note = $2, verified_by = $3, verified_at = NOW(), history = history || $4::jsonb
        WHERE id = $1 AND status = 'verified' RETURNING *`,
      [id, reason, adminId, step(adminId, "verification undone", { reason })],
    );
    if (!row) throw ApiError.notFound("No verified seva has this id.");
    await sql(`UPDATE referral_ledger SET status = 'reversed', reversed_by = $2, reversed_at = NOW(), reversed_reason = $3 WHERE credit_key = $1 AND status = 'credited'`, [
      `seva:${id}`,
      adminId,
      reason,
    ]);
    if (row.certificate_id) await revokeCertificate(row.certificate_id, reason, adminId).catch(() => undefined);
    await audit(adminId, "seva.undo", "seva_participation", id, { reason, points: row.points });
    return entity(row);
  });
}

export { PLACE_TAKEN };
