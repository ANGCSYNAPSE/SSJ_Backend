import { sql } from "../config/database.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { ApiError } from "../utils/ApiError.js";
import { NotificationModel } from "../models/notification.model.js";
import { audienceUserIds } from "./audience.service.js";

/**
 * Events as a programme: who sees them, who is told, who joins, who is approved, who came, who reviewed, who gets a
 * certificate. Nothing is ever deleted when an event ends: it simply moves to the past.
 */

/** Postgres "column/table does not exist": migration 058 has not been run yet. */
export const missingSchema = (error) => error?.code === "42703" || error?.code === "42P01";
export const NEEDS_UPDATE = "The database needs its update first: run `npm run migrate` on the backend.";

/** What visitors may see: published, and its publication time (if any) has come. */
export const LIVE = "e.status = 'published' AND (e.publish_at IS NULL OR e.publish_at <= NOW())";

const DAY = 24 * 60 * 60 * 1000;
/** An event with no end time is over a day after it starts. */
export const endOf = (event) => (event.endDate ? new Date(event.endDate).getTime() : new Date(event.startDate).getTime() + DAY);

/** draft | scheduled | upcoming | live | ended | cancelled */
export function phaseOf(event, now = Date.now()) {
  // before the database update an event has only its published flag
  const status = event.status ?? (event.isPublished ? "published" : "draft");
  if (status === "cancelled") return "cancelled";
  if (status !== "published") return "draft";
  if (event.publishAt && new Date(event.publishAt).getTime() > now) return "scheduled";
  if (now < new Date(event.startDate).getTime()) return "upcoming";
  return now > endOf(event) ? "ended" : "live";
}

export const toEvent = (row) => {
  const event = rowToEntity(row);
  return event && { ...event, phase: phaseOf(event) };
};

/** What the public may know of an event: not who was invited by name, nor when the team announced it. */
export const publicEvent = (event) => {
  const { audienceUsers: _people, audienceTeam: _team, announcedAt: _announced, ...rest } = event;
  return rest;
};

/** Whether a person can join now, and why not. Seats are counted only for those who come to attend. */
export function registrationState(event, takenSeats = 0, now = Date.now()) {
  const phase = phaseOf(event, now);
  if (phase === "cancelled") return { open: false, reason: "cancelled" };
  if (phase === "draft" || phase === "scheduled") return { open: false, reason: "not_published" };
  if (phase === "ended") return { open: false, reason: "ended" };
  if (event.registrationOpensAt && now < new Date(event.registrationOpensAt).getTime()) return { open: false, reason: "not_open_yet" };
  if (event.registrationClosesAt && now > new Date(event.registrationClosesAt).getTime()) return { open: false, reason: "closed" };
  const full = Boolean(event.registrationLimit) && takenSeats >= event.registrationLimit;
  return { open: true, reason: null, full };
}

/** For the record; never stops the action it describes. */
export async function audit(actorId, action, entity, entityId, detail = {}) {
  try {
    await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5::jsonb)`, [actorId ?? null, action, entity, entityId ?? null, JSON.stringify(detail)]);
  } catch (error) {
    if (!missingSchema(error)) console.error("[audit]", error.message);
  }
}

export async function findEvent(idOrSlug) {
  const byId = /^[0-9a-f-]{36}$/i.test(idOrSlug);
  const [row] = await sql(`SELECT e.* FROM events e WHERE ${byId ? "e.id = $1" : "e.slug = $1"}`, [idOrSlug]);
  return toEvent(row);
}

async function seatsTaken(eventId) {
  try {
    const [row] = await sql(`SELECT COUNT(*)::int AS n FROM event_registrations WHERE event_id = $1 AND role = 'attendee' AND status IN ('pending', 'approved')`, [eventId]);
    return row.n;
  } catch (error) {
    if (missingSchema(error)) return 0;
    throw error;
  }
}

/* ───────── Telling people about an event ───────── */

const linkTo = (event) => `/events/${event.slug || event.id}`;

/**
 * Tells the event's audience, once: volunteers are asked to volunteer and artists to perform where the event needs them,
 * and everyone else is invited to attend. Each person gets one message, whatever groups they are in.
 */
export async function announce(eventId) {
  let row;
  try {
    [row] = await sql(`UPDATE events e SET announced_at = NOW() WHERE e.id = $1 AND e.announced_at IS NULL AND ${LIVE} RETURNING e.*`, [eventId]);
  } catch (error) {
    if (missingSchema(error)) return 0;
    throw error;
  }
  if (!row) return 0;
  const event = toEvent(row);
  const groups = new Set(event.audience ?? ["all"]);
  const ids = async (audience) => (await audienceUserIds(audience)).map(String);

  const volunteers = groups.has("all") || groups.has("volunteers") ? await ids({ mode: "segment", segment: { volunteer: "yes" } }) : [];
  const artists = groups.has("all") || groups.has("artists") ? await ids({ mode: "segment", segment: { categories: ["artist", "dancer", "musician"] } }) : [];
  const everyone = new Set();
  if (groups.has("all")) (await ids({ mode: "all" })).forEach((id) => everyone.add(id));
  if (groups.has("paid_devotees") || groups.has("members")) (await sql(`SELECT id FROM users WHERE deleted_at IS NULL AND is_blocked = FALSE AND is_member = TRUE`)).forEach((r) => everyone.add(String(r.id)));
  if (groups.has("volunteers")) volunteers.forEach((id) => everyone.add(id));
  if (groups.has("artists")) artists.forEach((id) => everyone.add(id));
  (event.audienceUsers ?? []).forEach((id) => everyone.add(String(id)));
  // team members, by team, designation and body (an approved appointment)
  const team = event.audienceTeam;
  if (groups.has("team") && team && (team.teams?.length || team.designationIds?.length || team.bodyId)) {
    const segment = { ...(team.teams?.length ? { teams: team.teams } : {}), ...(team.designationIds?.length ? { designationIds: team.designationIds } : {}), ...(team.bodyId ? { bodyId: team.bodyId } : {}) };
    (await ids({ mode: "segment", segment })).forEach((id) => everyone.add(id));
  }

  const when = new Date(event.startDate).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const where = event.city || event.location;
  const base = { kind: "info", category: "event", link: linkTo(event), dedupeKey: `event-invite:${event.id}` };
  const data = (role) => ({ type: "event_invite", eventId: event.id, slug: event.slug ?? null, role });
  let sent = 0;
  // the most particular message first: the dedupe key keeps a person from getting a second, plainer one
  if (event.volunteersNeeded > 0 && volunteers.length) {
    sent += await NotificationModel.createMany({ ...base, userIds: volunteers, title: `Volunteers needed: ${event.title}`, message: `${when}, ${where}. ${event.volunteersNeeded} volunteers are needed. Would you like to help?`, data: data("volunteer") });
  }
  if (event.artistsNeeded > 0 && artists.length) {
    sent += await NotificationModel.createMany({ ...base, userIds: artists, title: `Artists invited: ${event.title}`, message: `${when}, ${where}. Would you like to perform?`, data: data("artist") });
  }
  if (event.allowAttendees && everyone.size) {
    sent += await NotificationModel.createMany({ ...base, userIds: [...everyone], title: `New event: ${event.title}`, message: `${when}, ${where}. Join us.`, data: data("attendee") });
  }
  return sent;
}

/** Announces the events whose publication time has come and whose audience has not been told. Cheap when there are none. */
export async function announceDue() {
  try {
    const due = await sql(`SELECT e.id FROM events e WHERE e.announced_at IS NULL AND ${LIVE} LIMIT 5`);
    for (const { id } of due) await announce(id);
  } catch (error) {
    if (!missingSchema(error)) console.error("[events] announcing:", error.message);
  }
}

/* ───────── Joining ───────── */

const historyEntry = (by, action, extra = {}) => JSON.stringify([{ at: new Date().toISOString(), by, action, ...extra }]);

/** Whether this person may take this part. */
async function mayTake(role, event, userId) {
  if (role === "attendee") {
    if (!event.allowAttendees) throw ApiError.badRequest("This event is for its volunteers and artists only.");
    return;
  }
  if (role === "volunteer") {
    if (!event.volunteersNeeded) throw ApiError.badRequest("This event is not asking for volunteers.");
    const [v] = await sql(`SELECT status FROM volunteers WHERE user_id = $1`, [userId]);
    if (!v) throw ApiError.badRequest("Register as a volunteer first, from your profile or the signup page.");
    if (["rejected", "blocked"].includes(v.status)) throw ApiError.forbidden("Your volunteer registration is not active.");
    return;
  }
  if (!event.artistsNeeded) throw ApiError.badRequest("This event is not asking for artists.");
  const [a] = await sql(`SELECT status FROM all_registrations WHERE user_id = $1 AND type::text IN ('artist', 'dancer', 'musician') ORDER BY created_at LIMIT 1`, [userId]);
  if (!a) throw ApiError.badRequest("Register as an artist, dancer or musician first.");
  if (["rejected", "blocked"].includes(a.status)) throw ApiError.forbidden("Your artist registration is not active.");
}

export async function join(eventIdOrSlug, userId, { role = "attendee", note, performanceType }) {
  const event = await findEvent(eventIdOrSlug);
  if (!event || event.phase === "draft" || event.phase === "scheduled") throw ApiError.notFound("Event not found.");
  const state = registrationState(event, await seatsTaken(event.id));
  if (!state.open) {
    const why = { cancelled: "This event has been cancelled.", ended: "This event is over.", not_open_yet: "Registration has not opened yet.", closed: "Registration has closed." };
    throw ApiError.badRequest(why[state.reason] ?? "Registration is not open.");
  }
  await mayTake(role, event, userId);

  const status = role === "attendee" && event.approvalMode === "auto" ? "approved" : "pending";
  const limit = role === "attendee" && event.registrationLimit ? event.registrationLimit : null;
  // one row per person and event; a cancelled one is opened again, keeping its story
  const [row] = await sql(
    `INSERT INTO event_registrations (event_id, user_id, role, status, note, performance_type, history, decided_at)
     -- every value typed: one used twice must not be read as two different types
     SELECT $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::text, $6::text, $7::jsonb, CASE WHEN $4::varchar = 'approved' THEN NOW() END
      WHERE $8::int IS NULL OR (SELECT COUNT(*) FROM event_registrations r WHERE r.event_id = $1::uuid AND r.role = 'attendee' AND r.status IN ('pending', 'approved')) < $8::int
     ON CONFLICT (event_id, user_id) DO UPDATE
       SET role = EXCLUDED.role, status = EXCLUDED.status, note = EXCLUDED.note, performance_type = EXCLUDED.performance_type,
           attendance = 'unknown', cancelled_by = NULL, cancelled_at = NULL, decided_at = EXCLUDED.decided_at, decided_by = NULL,
           history = event_registrations.history || EXCLUDED.history
       WHERE event_registrations.status = 'cancelled'
     RETURNING *, (xmax = 0) AS created`,
    [event.id, userId, role, status, note || null, performanceType || null, historyEntry("user", "joined", { role, status }), limit],
  );
  if (!row) {
    const [existing] = await sql(`SELECT status FROM event_registrations WHERE event_id = $1 AND user_id = $2`, [event.id, userId]);
    if (!existing || existing.status === "cancelled") throw ApiError.conflict("This event is full.");
    if (existing.status === "rejected") throw ApiError.forbidden("The team could not take your registration for this event.");
    throw ApiError.conflict("You have already joined this event.");
  }

  const registration = rowToEntity(row);
  await NotificationModel.notify(userId, {
    kind: status === "approved" ? "success" : "info",
    category: "event",
    title: status === "approved" ? `You are registered: ${event.title}` : `Registration received: ${event.title}`,
    message: status === "approved" ? "See you there. Jai Shri Shyam!" : "The team will confirm your place soon.",
    link: linkTo(event),
    dedupeKey: `event-joined:${registration.id}:${registration.history?.length ?? 1}`,
    // the pop-up offers "View" and "Cancel my place" (which cancels through the same join/cancel API)
    data: { type: "event_registration", eventId: event.id, slug: event.slug ?? null, status },
  });
  return { registration, event };
}

export async function cancel(eventIdOrSlug, userId) {
  const event = await findEvent(eventIdOrSlug);
  if (!event) throw ApiError.notFound("Event not found.");
  if (event.phase === "ended") throw ApiError.badRequest("This event is over.");
  const [row] = await sql(
    `UPDATE event_registrations SET status = 'cancelled', cancelled_by = 'user', cancelled_at = NOW(), history = history || $3::jsonb
      WHERE event_id = $1 AND user_id = $2 AND status IN ('pending', 'approved') RETURNING *`,
    [event.id, userId, historyEntry("user", "cancelled")],
  );
  if (!row) throw ApiError.notFound("You have not joined this event.");
  return rowToEntity(row);
}

/** One person's registration for an event (null when they have none). */
export async function myRegistration(eventId, userId) {
  try {
    const [row] = await sql(`SELECT * FROM event_registrations WHERE event_id = $1 AND user_id = $2`, [eventId, userId]);
    return rowToEntity(row);
  } catch (error) {
    if (missingSchema(error)) return null;
    throw error;
  }
}

/* ───────── The team deciding ───────── */

const DECISION_MESSAGES = {
  approved: (e) => ({ kind: "success", title: `You're confirmed: ${e.title}`, message: "Your place is confirmed. Jai Shri Shyam!" }),
  rejected: (e) => ({ kind: "warning", title: `Registration not confirmed: ${e.title}`, message: "The team could not confirm your place this time. Thank you for offering." }),
  cancelled: (e) => ({ kind: "warning", title: `Registration cancelled: ${e.title}`, message: "The team has cancelled your registration for this event." }),
};

export async function decide(eventId, registrationIds, change, adminId) {
  const event = await findEvent(eventId);
  if (!event) throw ApiError.notFound("Event not found.");
  if (change.attendance && change.attendance !== "unknown" && !["live", "ended"].includes(event.phase)) {
    throw ApiError.badRequest("Attendance can be marked once the event has begun.");
  }
  const sets = [];
  const params = [event.id, registrationIds];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (change.status) {
    sets.push(`status = ${add(change.status)}`, `decided_by = ${add(adminId)}`, "decided_at = NOW()");
    if (change.status === "cancelled") sets.push("cancelled_by = 'admin'", "cancelled_at = NOW()");
  }
  if (change.attendance) sets.push(`attendance = ${add(change.attendance)}`);
  if (change.adminNote !== undefined) sets.push(`admin_note = ${add(change.adminNote)}`);
  sets.push(`history = history || ${add(historyEntry("admin", "updated", { ...change, adminNote: undefined, adminId }))}::jsonb`);

  // the status only moves when it really changes, so nobody is told twice
  const rows = await sql(
    `UPDATE event_registrations r SET ${sets.join(", ")}
      WHERE r.event_id = $1 AND r.id = ANY($2::uuid[])
      RETURNING r.*, (SELECT status FROM event_registrations o WHERE o.id = r.id) AS before`,
    params,
  );
  for (const row of rows) {
    if (change.status && row.before !== change.status && DECISION_MESSAGES[change.status]) {
      await NotificationModel.notify(row.user_id, {
        category: "event",
        link: linkTo(event),
        dedupeKey: `event-${change.status}:${row.id}:${Date.now()}`,
        data: { type: "event_registration", eventId: event.id, slug: event.slug ?? null, status: change.status },
        ...DECISION_MESSAGES[change.status](event),
      });
    }
  }
  await audit(adminId, "event_registration.update", "event", event.id, { ids: registrationIds, ...change });
  return rows.map(rowToEntity);
}

/** Every registration of an event with what the team needs to decide: contact, place, skills or art. */
export async function registrationsOf(eventId) {
  const rows = await sql(
    `SELECT r.*, u.full_name, u.email, u.mobile, u.location, u.avatar_url,
            to_jsonb(u) ->> 'member_no' AS devotee_no,
            v.skills AS volunteer_skills, v.interests AS volunteer_interests, v.city AS volunteer_city, v.state AS volunteer_state, v.status AS volunteer_status,
            art.type AS artist_type, art.primary_specialty, art.experience
       FROM event_registrations r
       JOIN users u ON u.id = r.user_id
       LEFT JOIN volunteers v ON v.user_id = r.user_id
       LEFT JOIN LATERAL (
         SELECT 'artist' AS type, a.primary_specialty, a.experience FROM artists a WHERE a.user_id = r.user_id
         UNION ALL SELECT 'dancer', d.primary_specialty, d.experience FROM dancers d WHERE d.user_id = r.user_id
         UNION ALL SELECT 'musician', m.primary_specialty, m.experience FROM musicians m WHERE m.user_id = r.user_id
         LIMIT 1
       ) art ON TRUE
      WHERE r.event_id = $1
      ORDER BY r.created_at DESC`,
    [eventId],
  );
  return rows.map(rowToEntity);
}

/* ───────── A person's own events ───────── */

export async function eventsOf(userId) {
  const rows = await sql(
    `SELECT r.id AS registration_id, r.role, r.status AS registration_status, r.attendance, r.created_at AS joined_at, r.cancelled_at, r.cancelled_by,
            e.*,
            (SELECT c.number FROM certificates c WHERE c.registration_id = r.id AND c.status = 'issued' LIMIT 1) AS certificate_number,
            (SELECT rv.status FROM event_reviews rv WHERE rv.event_id = e.id AND rv.user_id = r.user_id) AS review_status
       FROM event_registrations r JOIN events e ON e.id = r.event_id
      WHERE r.user_id = $1
      ORDER BY e.start_date DESC`,
    [userId],
  );
  return rows.map((row) => {
    const item = toEvent(row);
    return publicEvent(item);
  });
}

/* ───────── Reviews ───────── */

export async function addReview(eventIdOrSlug, userId, { rating, body, images }) {
  const event = await findEvent(eventIdOrSlug);
  if (!event) throw ApiError.notFound("Event not found.");
  if (!event.reviewsEnabled) throw ApiError.badRequest("Reviews are not open for this event.");
  if (event.phase !== "ended") throw ApiError.badRequest("You can review the event once it is over.");
  const mine = await myRegistration(event.id, userId);
  if (!mine || mine.status !== "approved" || mine.attendance === "absent") throw ApiError.forbidden("Only those who took part can review this event.");
  const [row] = await sql(
    `INSERT INTO event_reviews (event_id, user_id, rating, body, images) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (event_id, user_id) DO NOTHING RETURNING *`,
    [event.id, userId, rating, body || null, JSON.stringify(images ?? [])],
  );
  if (!row) throw ApiError.conflict("You have already reviewed this event.");
  return rowToEntity(row);
}

export async function publishedReviews(eventId) {
  try {
    const rows = await sql(
      `SELECT rv.id, rv.rating, rv.body, rv.images, rv.created_at, u.full_name, u.avatar_url
         FROM event_reviews rv JOIN users u ON u.id = rv.user_id AND u.role <> 'admin'
        WHERE rv.event_id = $1 AND rv.status = 'published' ORDER BY rv.created_at DESC`,
      [eventId],
    );
    // the first name only, for the public page
    return rows.map((row) => ({ ...rowToEntity(row), fullName: undefined, name: String(row.full_name).trim().split(/\s+/)[0] }));
  } catch (error) {
    if (missingSchema(error)) return [];
    throw error;
  }
}

/* ───────── Certificates ───────── */

// Numbering, reading, checking and revoking are shared by every kind of certificate (certificates.service).
import { certificateNumber } from "./certificates.service.js";
export { certificateNumber };
export { certificatesOf, verifyCertificate, revoke as revokeCertificate } from "./certificates.service.js";

const KIND_FOR_RULE = { enrolled: "event_enrollment", participated: "event_participation", attended: "event_participation", completed: "event_participation" };

/** The registrations that meet the event's certificate rule. Joining alone never earns an attendance certificate. */
function eligibleWhere(rule) {
  // $2 (has the event ended?) is always mentioned, so the query has the same parameters whatever the rule
  switch (rule) {
    case "enrolled":
      return "r.status = 'approved' AND $2::boolean IS NOT NULL";
    case "participated":
      return "r.status = 'approved' AND r.attendance <> 'absent' AND $2::boolean";
    case "attended":
      return "r.status = 'approved' AND r.attendance = 'present' AND $2::boolean IS NOT NULL";
    case "completed":
      return "r.status = 'approved' AND r.attendance = 'present' AND $2::boolean";
    default:
      return "$2::boolean IS NULL AND FALSE";
  }
}

export async function issueCertificates(eventId, adminId, registrationIds) {
  const event = await findEvent(eventId);
  if (!event) throw ApiError.notFound("Event not found.");
  if (event.certificateRule === "none") throw ApiError.badRequest("Choose when this event gives certificates first (in the event's settings).");
  const ended = event.phase === "ended";
  const rows = await sql(
    `SELECT r.id, r.user_id FROM event_registrations r
      WHERE r.event_id = $1 AND ${eligibleWhere(event.certificateRule)} ${registrationIds?.length ? "AND r.id = ANY($3::uuid[])" : "AND $3::uuid[] IS NULL"}
        AND NOT EXISTS (SELECT 1 FROM certificates c WHERE c.registration_id = r.id AND c.status IN ('issued', 'pending'))`,
    [event.id, ended, registrationIds?.length ? registrationIds : null],
  );
  const kind = KIND_FOR_RULE[event.certificateRule];
  let issued = 0;
  for (const row of rows) {
    const [made] = await sql(
      `INSERT INTO certificates (number, user_id, kind, type_id, event_id, registration_id, title, detail, issued_by, approved_by, approved_at)
       VALUES ($1::varchar, $2::uuid, $3::varchar, (SELECT id FROM certificate_types WHERE key = $3::varchar), $4::uuid, $5::uuid, $6::varchar, $7::jsonb, $8::uuid, $8::uuid, NOW())
       ON CONFLICT DO NOTHING RETURNING id, number`,
      [certificateNumber(), row.user_id, kind, event.id, row.id, event.title, JSON.stringify({ date: event.startDate, place: event.city || event.location }), adminId],
    );
    if (!made) continue;
    issued += 1;
    await NotificationModel.notify(row.user_id, {
      kind: "success",
      category: "event",
      title: "Your certificate is ready",
      message: `Your certificate for ${event.title} is in your profile.`,
      link: `/certificates/${made.number}`,
      dedupeKey: `certificate:${made.id}`,
      data: { type: "certificate", number: made.number },
    });
  }
  await audit(adminId, "certificate.issue", "event", event.id, { issued, rule: event.certificateRule });
  return { issued, eligible: rows.length };
}
