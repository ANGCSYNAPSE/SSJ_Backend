import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { renameTeam, teamName, teamNames } from "../utils/teamName.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";

/**
 * Certificates (migration 062). A certificate has a type (what it is for, and its words in each language) and a template
 * (how it looks). The website draws it from what `verify` returns, in any language the type has words for, so changing the
 * language never changes the person's name: a name is shown in another language only as it was saved for that language.
 *
 * Who earns what is decided here, never by the person asking:
 *   membership: a paid member · volunteer: an approved volunteer · referrals: at least N people joined with their code
 *   event: the event's own rule (events.service) · team: an approved appointment to a designation that gives certificates
 *   manual: the team chooses (special recognition, achievements, seva appreciation)
 */

export const DESIGNS = ["shyam", "royal", "sapphire", "emerald", "golden", "temple"];
export const RULES = ["manual", "membership", "volunteer", "referrals", "event", "team", "seva"];
export const CATEGORIES = ["membership", "volunteer", "seva", "referral", "event", "team", "special"];
const LIVE = ["issued", "pending"];
const NEEDS_UPDATE = "The database needs its update first: run `npm run migrate` on the backend.";
const missingSchema = (error) => error?.code === "42703" || error?.code === "42P01";
const entity = (row) => rowToEntity(row);

/** Turns a missing table into a clear message instead of a crash, before the migration has run. */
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

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** SJ-2026-XXXXXXX: seven letters and digits that cannot be mistaken for one another. */
export function certificateNumber() {
  return `SJ-${new Date().getFullYear()}-${Array.from(randomBytes(7), (b) => ALPHABET[b % ALPHABET.length]).join("")}`;
}

/* ───────── Languages ───────── */

const LANGUAGES_KEY = "certificate_languages";
export const DEFAULT_LANGUAGES = [
  { code: "en", name: "English" },
  { code: "hi", name: "हिन्दी" },
];

export async function readLanguages() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [LANGUAGES_KEY]).catch(() => []);
  const list = Array.isArray(row?.value) ? row.value.filter((l) => l && typeof l.code === "string" && typeof l.name === "string") : [];
  return list.some((l) => l.code === "en") ? list : DEFAULT_LANGUAGES;
}

export async function saveLanguages(languages, adminId) {
  if (!languages.some((l) => l.code === "en")) throw ApiError.badRequest("English must stay: it is what a missing translation falls back to.");
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [LANGUAGES_KEY, JSON.stringify(languages), adminId],
  );
  await audit(adminId, "certificate.languages", "certificate", null, { languages: languages.map((l) => l.code) });
  return readLanguages();
}

/* ───────── Templates ───────── */

export function listTemplates({ includeInactive = true } = {}) {
  return guarded(async () =>
    (
      await sql(
        `SELECT t.*, (SELECT COUNT(*)::int FROM certificates c WHERE c.template_id = t.id) AS used
           FROM certificate_templates t ${includeInactive ? "" : "WHERE t.is_active"} ORDER BY t.is_default DESC, t.name`,
      )
    ).map(entity),
  );
}

const TEMPLATE_COLUMNS = {
  name: "name",
  design: "design",
  backgroundUrl: "background_url",
  logoUrl: "logo_url",
  showLogo: "show_logo",
  showSeal: "show_seal",
  showQr: "show_qr",
  signatories: "signatories",
  isActive: "is_active",
};

const duplicate = (error, what) => {
  if (error?.code === "23505") throw ApiError.conflict(`Another ${what} already has this name.`);
  throw error;
};

export function saveTemplate(id, input, adminId) {
  return guarded(async () => {
    const fields = Object.entries(TEMPLATE_COLUMNS).filter(([key]) => input[key] !== undefined);
    const values = fields.map(([key]) => (key === "signatories" ? JSON.stringify(input[key]) : input[key]));
    let row;
    if (id) {
      if (input.isActive === false) {
        const [current] = await sql(`SELECT is_default FROM certificate_templates WHERE id = $1`, [id]);
        if (current?.is_default) throw ApiError.badRequest("Choose another default template before switching this one off.");
      }
      const set = fields.map(([, column], i) => `${column} = $${i + 2}${column === "signatories" ? "::jsonb" : ""}`);
      [row] = await sql(`UPDATE certificate_templates SET ${[...set, `updated_by = $${fields.length + 2}`].join(", ")} WHERE id = $1 RETURNING *`, [
        id,
        ...values,
        adminId,
      ]).catch((e) => duplicate(e, "template"));
      if (!row) throw ApiError.notFound("Template not found.");
    } else {
      const columns = fields.map(([, column]) => column);
      const marks = fields.map(([, column], i) => `$${i + 1}${column === "signatories" ? "::jsonb" : ""}`);
      [row] = await sql(
        `INSERT INTO certificate_templates (${[...columns, "created_by", "updated_by"].join(", ")}) VALUES (${[...marks, `$${fields.length + 1}`, `$${fields.length + 1}`].join(", ")}) RETURNING *`,
        [...values, adminId],
      ).catch((e) => duplicate(e, "template"));
    }
    if (input.isDefault) {
      if (!row.is_active) throw ApiError.badRequest("Switch the template on before making it the default.");
      await sql.transaction([
        sql(`UPDATE certificate_templates SET is_default = FALSE WHERE is_default AND id <> $1`, [row.id]),
        sql(`UPDATE certificate_templates SET is_default = TRUE WHERE id = $1`, [row.id]),
      ]);
      row.is_default = true;
    }
    await audit(adminId, id ? "certificate.template.update" : "certificate.template.create", "certificate_template", row.id, { name: row.name });
    return entity(row);
  });
}

/** Deletes a template nobody uses; one already used by a certificate or a type is switched off instead, so nothing changes look. */
export function deleteTemplate(id, adminId) {
  return guarded(async () => {
    const [row] = await sql(
      `SELECT t.*, EXISTS (SELECT 1 FROM certificates c WHERE c.template_id = t.id) OR EXISTS (SELECT 1 FROM certificate_types y WHERE y.template_id = t.id) AS used
         FROM certificate_templates t WHERE t.id = $1`,
      [id],
    );
    if (!row) throw ApiError.notFound("Template not found.");
    if (row.is_default) throw ApiError.badRequest("This is the default template. Make another one the default first.");
    if (row.used) {
      await sql(`UPDATE certificate_templates SET is_active = FALSE, updated_by = $2 WHERE id = $1`, [id, adminId]);
      await audit(adminId, "certificate.template.disable", "certificate_template", id, { name: row.name });
      return { deleted: false, message: "This template is in use, so it was switched off instead of deleted." };
    }
    await sql(`DELETE FROM certificate_templates WHERE id = $1`, [id]);
    await audit(adminId, "certificate.template.delete", "certificate_template", id, { name: row.name });
    return { deleted: true, message: "Template deleted." };
  });
}

/* ───────── Types ───────── */

export function listTypes({ includeInactive = true } = {}) {
  return guarded(async () =>
    (
      await sql(
        `SELECT y.*, (SELECT COUNT(*)::int FROM certificates c WHERE c.type_id = y.id AND c.status = 'issued') AS issued,
                (SELECT COUNT(*)::int FROM certificates c WHERE c.type_id = y.id AND c.status = 'pending') AS pending
           FROM certificate_types y ${includeInactive ? "" : "WHERE y.is_active"} ORDER BY y.sort_order, y.created_at`,
      )
    ).map(entity),
  );
}

export async function findType(idOrKey) {
  const byId = /^[0-9a-f-]{36}$/i.test(String(idOrKey));
  const [row] = await sql(`SELECT * FROM certificate_types WHERE ${byId ? "id = $1" : "key = $1"}`, [idOrKey]);
  return row ? entity(row) : null;
}

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 34) || "certificate";

export function saveType(id, input, adminId) {
  return guarded(async () => {
    const current = id ? await findType(id) : null;
    if (id && !current) throw ApiError.notFound("Certificate type not found.");
    // The code relies on what a built-in type is for; its words, look and approval can change, not its rule.
    if (current?.isSystem && input.rule && input.rule !== current.rule) throw ApiError.badRequest("A built-in type keeps its rule.");
    const next = { ...current, ...input };
    if (next.rule === "referrals" && !next.ruleValue) throw ApiError.badRequest("Say how many people they must bring in.");
    if (!next.texts?.en?.title) throw ApiError.badRequest("Give the English words at least: they are used where a language has none.");
    if (next.templateId) {
      const [t] = await sql(`SELECT 1 FROM certificate_templates WHERE id = $1`, [next.templateId]);
      if (!t) throw ApiError.badRequest("That template does not exist.");
    }
    const values = [
      JSON.stringify(next.names),
      next.category,
      next.rule ?? "manual",
      next.rule === "referrals" ? next.ruleValue : null,
      JSON.stringify(next.texts),
      next.templateId ?? null,
      Boolean(next.requiresApproval),
      next.isActive !== false,
      next.sortOrder ?? 0,
      next.description ?? null,
    ];
    let row;
    if (current) {
      [row] = await sql(
        `UPDATE certificate_types SET names = $2::jsonb, category = $3, rule = $4, rule_value = $5, texts = $6::jsonb, template_id = $7,
                requires_approval = $8, is_active = $9, sort_order = $10, description = $11 WHERE id = $1 RETURNING *`,
        [id, ...values],
      );
    } else {
      let key = slug(input.names.en);
      const taken = new Set((await sql(`SELECT key FROM certificate_types WHERE key LIKE $1`, [`${key}%`])).map((r) => r.key));
      for (let n = 2; taken.has(key); n += 1) key = `${slug(input.names.en)}_${n}`;
      [row] = await sql(
        `INSERT INTO certificate_types (key, names, category, rule, rule_value, texts, template_id, requires_approval, is_active, sort_order, description)
         VALUES ($1, $2::jsonb, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11) RETURNING *`,
        [key, ...values],
      );
    }
    await audit(adminId, current ? "certificate.type.update" : "certificate.type.create", "certificate_type", row.id, { key: row.key });
    return entity(row);
  });
}

export function deleteType(id, adminId) {
  return guarded(async () => {
    const type = await findType(id);
    if (!type) throw ApiError.notFound("Certificate type not found.");
    if (type.isSystem) throw ApiError.badRequest("Built-in types cannot be deleted. Switch it off instead.");
    const [used] = await sql(`SELECT 1 FROM certificates WHERE type_id = $1 LIMIT 1`, [id]);
    if (used) {
      await sql(`UPDATE certificate_types SET is_active = FALSE WHERE id = $1`, [id]);
      await audit(adminId, "certificate.type.disable", "certificate_type", id, { key: type.key });
      return { deleted: false, message: "Certificates of this type exist, so it was switched off instead of deleted." };
    }
    await sql(`DELETE FROM certificate_types WHERE id = $1`, [id]);
    await audit(adminId, "certificate.type.delete", "certificate_type", id, { key: type.key });
    return { deleted: true, message: "Certificate type deleted." };
  });
}

/* ───────── Making certificates ───────── */

const typeName = (type) => type.names?.en ?? type.key;

async function tell(userId, made, type, pending) {
  if (pending) return;
  await NotificationModel.notify(userId, {
    kind: "success",
    category: "certificate",
    title: "Your certificate is ready",
    message: `Your ${typeName(type)}${made.title && made.title !== typeName(type) ? ` (${made.title})` : ""} is in your profile.`,
    link: `/certificates/${made.number}`,
    dedupeKey: `certificate:${made.id}`,
    data: { type: "certificate", number: made.number },
  }).catch((error) => console.error("[certificate notify]", error.message));
}

/**
 * Makes one certificate. Returns it, or null when the person already holds a live one that the database allows only once
 * (one per event, per appointment, or once-only kinds such as membership).
 */
async function create({ userId, type, title, detail = {}, templateId = null, lang = "en", eventId = null, registrationId = null, appointmentId = null, actorId = null, pending = false }) {
  const [made] = await sql(
    `INSERT INTO certificates (number, user_id, kind, type_id, template_id, event_id, registration_id, appointment_id, title, detail, lang, status, issued_by, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15)
     ON CONFLICT DO NOTHING RETURNING *`,
    [
      certificateNumber(),
      userId,
      type.key,
      type.id,
      templateId,
      eventId,
      registrationId,
      appointmentId,
      String(title || typeName(type)).slice(0, 255),
      JSON.stringify(detail),
      lang,
      pending ? "pending" : "issued",
      actorId,
      pending ? null : actorId,
      pending ? null : new Date().toISOString(),
    ],
  );
  if (made) await tell(userId, made, type, pending);
  return made ?? null;
}

/**
 * Issues a certificate of a built-in type for something the code has already checked (a verified seva). It waits for
 * approval when the type says so. Returns the certificate, or null when the type is missing or switched off.
 */
export async function issueFor({ userId, typeKey, title, detail = {}, actorId = null }) {
  const type = await findType(typeKey).catch((error) => {
    if (missingSchema(error)) return null;
    throw error;
  });
  if (!type?.isActive) return null;
  return create({ userId, type, title, detail, actorId, pending: type.requiresApproval });
}

/** Who meets a rule, as a condition on `u` (users). `need` is the placeholder for the type's number (referrals needed). */
const ELIGIBLE = {
  membership: () => `EXISTS (SELECT 1 FROM registration_payments p WHERE p.user_id = u.id AND p.status = 'paid')`,
  volunteer: () => `EXISTS (SELECT 1 FROM volunteers v WHERE v.user_id = u.id AND v.status = 'approved')`,
  referrals: (need) => `(SELECT COUNT(*) FROM referrals r WHERE r.referrer_id = u.id) >= ${need}::int`,
};

/** The people a rule-made type is due to, who do not hold a live one yet. */
export function eligiblePeople(typeId) {
  return guarded(async () => {
    const type = await findType(typeId);
    if (!type) throw ApiError.notFound("Certificate type not found.");
    const rule = ELIGIBLE[type.rule];
    if (!rule) return { type, people: [], note: RULE_NOTE[type.rule] };
    const params = [type.key];
    const where = rule(type.rule === "referrals" ? `$${params.push(type.ruleValue ?? 1)}` : null);
    const rows = await sql(
      `SELECT u.id AS user_id, u.full_name, u.email, u.mobile, (SELECT COUNT(*)::int FROM referrals r WHERE r.referrer_id = u.id) AS referrals
         FROM users u
        WHERE ${where} AND NOT EXISTS (SELECT 1 FROM certificates c WHERE c.user_id = u.id AND c.kind = $1 AND c.status IN ('issued', 'pending'))
        ORDER BY u.full_name LIMIT 5000`,
      params,
    );
    return { type, people: rows.map(entity) };
  });
}

const RULE_NOTE = {
  event: "Event certificates are issued from the event's own page (Events → Manage → Certificates), by the event's rule.",
  team: "Team certificates are issued by themselves when an appointment is approved, and replaced when the designation changes.",
  seva: "Seva certificates follow verified seva (coming with seva activities).",
  manual: null,
};

/**
 * The team issues a type to chosen people. A type made by a rule is issued only to those who meet it, unless the team says
 * why it should be issued anyway (`override`, kept in the audit log). Returns how many were issued and why others were not.
 */
export function issue(input, adminId) {
  return guarded(async () => {
    const type = await findType(input.typeId);
    if (!type) throw ApiError.notFound("Certificate type not found.");
    if (!type.isActive) throw ApiError.badRequest("This certificate type is switched off.");
    if ((type.rule === "event" || type.rule === "team") && !input.override)
      throw ApiError.badRequest(`${RULE_NOTE[type.rule]} To issue one anyway, give a reason.`);
    if (type.rule === "manual" && !input.title?.trim()) throw ApiError.badRequest("Say what this certificate is for.");
    if (input.templateId) {
      const [t] = await sql(`SELECT is_active FROM certificate_templates WHERE id = $1`, [input.templateId]);
      if (!t?.is_active) throw ApiError.badRequest("That template is not available.");
    }

    const params = [input.userIds];
    const rule = ELIGIBLE[type.rule];
    const eligible = rule ? rule(type.rule === "referrals" ? `$${params.push(type.ruleValue ?? 1)}` : null) : "TRUE";
    const people = await sql(
      `SELECT u.id, u.full_name, (SELECT COUNT(*)::int FROM referrals r WHERE r.referrer_id = u.id) AS referrals, (${eligible}) AS eligible
         FROM users u WHERE u.id = ANY($1::uuid[])`,
      params,
    );
    const skipped = input.userIds.filter((id) => !people.some((p) => p.id === id)).map((userId) => ({ userId, reason: "No such account." }));
    let issued = 0;
    for (const person of people) {
      if (!person.eligible && !input.override) {
        skipped.push({ userId: person.id, name: person.full_name, reason: RULE_REASON[type.rule] ?? "Does not meet the rule." });
        continue;
      }
      const detail = {
        ...(input.titles ? { titles: input.titles } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(type.rule === "referrals" ? { count: person.referrals } : {}),
        ...(input.date ? { date: input.date } : {}),
        ...(input.override ? { override: input.override } : {}),
      };
      const made = await create({ userId: person.id, type, title: input.title?.trim() || typeName(type), detail, templateId: input.templateId ?? null, lang: input.lang ?? "en", eventId: input.eventId ?? null, actorId: adminId });
      if (made) issued += 1;
      else skipped.push({ userId: person.id, name: person.full_name, reason: "Already holds this certificate." });
    }
    await audit(adminId, "certificate.issue", "certificate_type", type.id, { key: type.key, issued, skipped: skipped.length, override: input.override ?? null, title: input.title ?? null });
    return { issued, skipped };
  });
}

const RULE_REASON = {
  membership: "Not a paid member.",
  volunteer: "Not an approved volunteer.",
  referrals: "Has not brought in enough people yet.",
};

/** Approves certificates waiting for the team; they are issued (and the holder told) now. */
export function approve(ids, adminId) {
  return guarded(async () => {
    const rows = await sql(
      `UPDATE certificates SET status = 'issued', approved_by = $2, approved_at = NOW(), issued_at = NOW()
        WHERE id = ANY($1::uuid[]) AND status = 'pending' RETURNING *`,
      [ids, adminId],
    );
    for (const row of rows) {
      const type = row.type_id ? await findType(row.type_id) : { key: row.kind, names: { en: "certificate" } };
      await tell(row.user_id, row, type, false);
    }
    await audit(adminId, "certificate.approve", "certificate", null, { ids: rows.map((r) => r.id), numbers: rows.map((r) => r.number) });
    return { approved: rows.length };
  });
}

export function reject(id, reason, adminId) {
  return guarded(async () => {
    const [row] = await sql(
      `UPDATE certificates SET status = 'rejected', revoked_by = $2, revoked_at = NOW(), revoke_reason = $3 WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id, adminId, reason],
    );
    if (!row) throw ApiError.notFound("No certificate waiting for approval has this id.");
    await audit(adminId, "certificate.reject", "certificate", id, { reason, number: row.number });
    return entity(row);
  });
}

export function revoke(id, reason, adminId) {
  return guarded(async () => {
    const [row] = await sql(
      `UPDATE certificates SET status = 'revoked', revoked_by = $2, revoked_at = NOW(), revoke_reason = $3 WHERE id = $1 AND status = 'issued' RETURNING *`,
      [id, adminId, reason],
    );
    if (!row) throw ApiError.notFound("Certificate not found, or no longer valid.");
    await audit(adminId, "certificate.revoke", "certificate", id, { reason, number: row.number });
    await NotificationModel.notify(row.user_id, {
      kind: "warning",
      category: "certificate",
      title: "A certificate was withdrawn",
      message: `Certificate ${row.number} (${row.title}) is no longer valid. Reason: ${reason}`,
      link: "/profile#certificates",
      dedupeKey: `certificate-revoked:${row.id}`,
    }).catch(() => undefined);
    return entity(row);
  });
}

/**
 * Replaces a valid certificate with a new one (a new number), optionally in another template, language or wording. The old
 * one stays on record as "replaced", pointing at the new one, so its number still tells whoever checks it where to look.
 */
function replace(id, { templateId, lang, title, detail, reason, status = "replaced" }, actorId) {
  const newId = randomUUID();
  return sql(
    `WITH old AS (
       UPDATE certificates SET status = $9, replaced_by = $2, revoked_by = $3, revoked_at = NOW(), revoke_reason = $4
        WHERE id = $1 AND status = 'issued' RETURNING *
     )
     INSERT INTO certificates (id, number, user_id, kind, type_id, template_id, event_id, registration_id, appointment_id, title, detail, lang, status, issued_by, approved_by, approved_at)
     SELECT $2, $5, user_id, kind, type_id, COALESCE($6, template_id), event_id, registration_id, appointment_id, COALESCE($7, title),
            COALESCE($10::jsonb, detail), COALESCE($8, lang), 'issued', $3, $3, NOW()
       FROM old RETURNING *`,
    [id, newId, actorId, reason, certificateNumber(), templateId ?? null, title ?? null, lang ?? null, status, detail ? JSON.stringify(detail) : null],
  );
}

export function reissue(id, input, adminId) {
  return guarded(async () => {
    if (input.templateId) {
      const [t] = await sql(`SELECT is_active FROM certificate_templates WHERE id = $1`, [input.templateId]);
      if (!t?.is_active) throw ApiError.badRequest("That template is not available.");
    }
    const [current] = await sql(`SELECT detail FROM certificates WHERE id = $1`, [id]);
    const detail = input.titles ? { ...(current?.detail ?? {}), titles: input.titles } : null;
    const [made] = await replace(id, { templateId: input.templateId, lang: input.lang, title: input.title, detail, reason: input.reason }, adminId);
    if (!made) throw ApiError.notFound("Certificate not found, or no longer valid.");
    const type = made.type_id ? await findType(made.type_id) : { key: made.kind, names: { en: "certificate" } };
    await tell(made.user_id, made, type, false);
    await audit(adminId, "certificate.reissue", "certificate", id, { reason: input.reason, newNumber: made.number });
    return entity(made);
  });
}

/* ───────── Team certificates follow appointments ───────── */

/**
 * Keeps a person's team certificates in step with their appointments: a certificate for each approved appointment to a
 * designation that gives one; a new certificate (the old one "replaced") when the designation or body changes; and the
 * certificate marked "ended" when the appointment ends. Called after every team action; it never stops that action.
 */
export async function syncTeamCertificates(userId) {
  try {
    const appointments = await sql(
      `SELECT a.id, a.status, a.designation_id, a.body_id, COALESCE(a.decided_at, a.updated_at) AS since, d.name AS designation,
              d.certificate_eligible, b.name AS place, b.type AS place_type, b.team
         FROM team_appointments a JOIN designations d ON d.id = a.designation_id JOIN org_bodies b ON b.id = a.body_id
        WHERE a.user_id = $1`,
      [userId],
    );
    const live = await sql(`SELECT * FROM certificates WHERE user_id = $1 AND appointment_id IS NOT NULL AND status IN ('issued', 'pending')`, [userId]);
    const types = new Map((await sql(`SELECT * FROM certificate_types WHERE rule = 'team'`)).map((t) => [t.key, entity(t)]));

    for (const a of appointments) {
      const held = live.find((c) => c.appointment_id === a.id);
      const due = a.status === "approved" && a.certificate_eligible;
      if (!due) {
        if (held && a.status !== "approved")
          await sql(`UPDATE certificates SET status = 'ended', revoked_at = NOW(), revoke_reason = 'The appointment ended.' WHERE id = $1 AND status IN ('issued', 'pending')`, [held.id]);
        continue;
      }
      const found = types.get(`${a.team}_team`);
      if (!found?.isActive) continue;
      const type = { ...found, names: renameTeam(found.names, a.team, a.place_type) };
      const detail = { designationId: a.designation_id, bodyId: a.body_id, designation: a.designation, place: a.place, team: a.team, teamName: teamName(a.team, a.place_type), date: a.since };
      const title = `${a.designation}, ${a.place}`;
      if (!held) {
        await create({ userId, type, title, detail, appointmentId: a.id, pending: type.requiresApproval });
      } else if (held.detail?.designationId !== a.designation_id || held.detail?.bodyId !== a.body_id) {
        if (held.status === "pending") {
          await sql(`UPDATE certificates SET title = $2, detail = $3::jsonb WHERE id = $1 AND status = 'pending'`, [held.id, title, JSON.stringify(detail)]);
        } else {
          const [made] = await replace(held.id, { title, detail, reason: "The designation changed." }, null);
          if (made) await tell(userId, made, type, false);
        }
      }
    }
    // a certificate whose appointment was deleted
    for (const c of live) {
      if (!appointments.some((a) => a.id === c.appointment_id))
        await sql(`UPDATE certificates SET status = 'ended', revoked_at = NOW(), revoke_reason = 'The appointment ended.' WHERE id = $1`, [c.id]);
    }
  } catch (error) {
    if (!missingSchema(error)) console.error("[team certificates]", error.message);
  }
}

/* ───────── Reading ───────── */

const SELECT = `
  SELECT c.*, u.full_name, u.name_translations, u.mobile, u.email,
         y.key AS type_key, y.names AS type_names, y.category AS type_category,
         e.slug AS event_slug, e.start_date AS event_date, e.city AS event_city, e.location AS event_location,
         r.number AS replaced_by_number, tb.type AS place_type
    FROM certificates c
    JOIN users u ON u.id = c.user_id
    LEFT JOIN certificate_types y ON y.id = c.type_id
    LEFT JOIN events e ON e.id = c.event_id
    LEFT JOIN certificates r ON r.id = c.replaced_by
    -- a team certificate: the kind of place they serve in, which says which team it is
    LEFT JOIN org_bodies tb ON tb.id::text = c.detail ->> 'bodyId'`;

const listed = (row) => {
  const { nameTranslations, typeNames: names, placeType, mobile, email, ...rest } = entity(row);
  const typeNames = renameTeam(names, rest.detail?.team, placeType);
  return { ...rest, holder: row.full_name, holderNames: nameTranslations ?? {}, typeName: typeNames?.en ?? row.kind, typeNames: typeNames ?? {}, mobile, email };
};

/** A person's own certificates (those turned down or replaced are left out: the replacement is there). */
export async function certificatesOf(userId) {
  try {
    const rows = await sql(`${SELECT} WHERE c.user_id = $1 AND c.status NOT IN ('rejected', 'replaced') ORDER BY c.issued_at DESC`, [userId]);
    return rows.map((row) => {
      const { mobile: _m, email: _e, ...rest } = listed(row);
      return rest;
    });
  } catch (error) {
    if (missingSchema(error)) return [];
    throw error;
  }
}

export function listCertificates({ status, typeId, q, limit = 50, offset = 0 } = {}) {
  return guarded(async () => {
    const where = [];
    const params = [];
    if (status) where.push(`c.status = $${params.push(status)}`);
    if (typeId) where.push(`c.type_id = $${params.push(typeId)}`);
    if (q) where.push(`(u.full_name ILIKE $${params.push(`%${q}%`)} OR u.mobile ILIKE $${params.length} OR u.email ILIKE $${params.length} OR c.number ILIKE $${params.length} OR c.title ILIKE $${params.length})`);
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [rows, [count]] = await Promise.all([
      sql(`${SELECT} ${filter} ORDER BY c.issued_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
      sql(`SELECT COUNT(*)::int AS total FROM certificates c JOIN users u ON u.id = c.user_id ${filter}`, params),
    ]);
    return { items: rows.map(listed), total: count.total };
  });
}

/**
 * Everything needed to check and draw a certificate, for anyone holding its number: whose it is (the name as saved in each
 * language), what it is for, whether it still stands, the type's words in every language, and the template's look.
 */
export async function verifyCertificate(number) {
  const [row] = await sql(`${SELECT} WHERE c.number = $1 AND c.status <> 'rejected'`, [String(number).toUpperCase()]).catch((error) => {
    if (missingSchema(error)) return [];
    throw error;
  });
  if (!row) throw ApiError.notFound("No certificate has this number.");
  const [type] = row.type_id ? await sql(`SELECT texts, names, template_id FROM certificate_types WHERE id = $1`, [row.type_id]) : [];
  // the certificate's own template, else its type's, else the default (a template switched off later still draws what it drew)
  const TEMPLATE = `SELECT name, design, background_url, logo_url, show_logo, show_seal, show_qr, signatories FROM certificate_templates`;
  const chosen = row.template_id ?? type?.template_id;
  const [template] = (chosen ? await sql(`${TEMPLATE} WHERE id = $1`, [chosen]) : []).concat(await sql(`${TEMPLATE} WHERE is_default LIMIT 1`));
  const detail = row.detail ?? {};
  const typeNames = renameTeam(type?.names ?? {}, detail.team, row.place_type);
  return {
    number: row.number,
    kind: row.kind,
    typeName: typeNames.en ?? row.kind,
    typeNames,
    title: row.title,
    status: row.status,
    lang: row.lang ?? "en",
    issuedAt: row.issued_at,
    endedAt: row.status === "issued" ? null : row.revoked_at,
    // why it stopped counting, when that is about the certificate and not private (a revocation's reason stays with the team)
    endedBecause: row.status === "replaced" || row.status === "ended" ? row.revoke_reason : null,
    replacedBy: row.status === "replaced" ? row.replaced_by_number : null,
    holder: row.full_name,
    holderNames: row.name_translations ?? {},
    detail: {
      date: detail.date ?? detail.eventDate ?? row.event_date ?? null,
      place: detail.place ?? null,
      designation: detail.designation ?? null,
      team: detail.team ?? null,
      teamNames: detail.team ? teamNames(detail.team, row.place_type) : null,
      count: detail.count ?? null,
      titles: detail.titles ?? null,
      eventPlace: detail.place ?? row.event_city ?? row.event_location ?? null,
    },
    eventSlug: row.event_slug ?? null,
    texts: type?.texts ?? {},
    template: template
      ? {
          design: DESIGNS.includes(template.design) ? template.design : "shyam",
          backgroundUrl: template.background_url,
          logoUrl: template.logo_url,
          showLogo: template.show_logo,
          showSeal: template.show_seal,
          showQr: template.show_qr,
          signatories: template.signatories ?? [],
        }
      : { design: "shyam", backgroundUrl: null, logoUrl: null, showLogo: true, showSeal: true, showQr: true, signatories: [] },
    languages: await readLanguages(),
    verifyUrl: `${env.siteUrl}/certificates/${row.number}`,
  };
}

/* ───────── Names in other languages ───────── */

export async function readNames(userId) {
  const [row] = await sql(`SELECT full_name, name_translations FROM users WHERE id = $1`, [userId]).catch((error) => {
    if (missingSchema(error)) return [{ full_name: null, name_translations: {} }];
    throw error;
  });
  if (!row) throw ApiError.notFound("Account not found.");
  return { name: row.full_name, names: row.name_translations ?? {} };
}

/** Saves how the person's name is written in each language. An empty one is removed (the name is then used as it is). */
export function saveNames(userId, names, actorId) {
  return guarded(async () => {
    const codes = new Set((await readLanguages()).map((l) => l.code));
    const clean = Object.fromEntries(
      Object.entries(names)
        .filter(([code, value]) => code !== "en" && codes.has(code) && typeof value === "string" && value.trim())
        .map(([code, value]) => [code, value.trim().replace(/\s+/g, " ")]),
    );
    const [row] = await sql(`UPDATE users SET name_translations = $2::jsonb WHERE id = $1 RETURNING full_name, name_translations`, [userId, JSON.stringify(clean)]);
    if (!row) throw ApiError.notFound("Account not found.");
    if (actorId && actorId !== userId) await audit(actorId, "certificate.names", "user", userId, { names: clean });
    return { name: row.full_name, names: row.name_translations };
  });
}

export function setupFor() {
  return guarded(async () => {
    const [types, templates, languages] = await Promise.all([listTypes(), listTemplates(), readLanguages()]);
    return { types, templates, languages, designs: DESIGNS, siteUrl: env.siteUrl };
  });
}
