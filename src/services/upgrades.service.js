import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { NotificationModel } from "../models/notification.model.js";
import { ApiError } from "../utils/ApiError.js";
import { confirmPayment, createRazorpayOrder, refundRazorpayPayment, verifyPaymentSignature } from "./razorpay.service.js";
import { syncTeamCertificates } from "./certificates.service.js";
import { rebuildAllocations } from "./teamPayments.service.js";
import { confirm as confirmPoints, planPayment, refund as refundPoints, release as releasePoints, reserve as reservePoints } from "./wallet.service.js";

/**
 * Member upgrades (migrations 068, 077). Everyone who registers is a normal member. A member chooses where they will serve
 * (the place gives the member level: National, State, District, ... Village member) and a designation, and sends a request.
 * Nothing is paid until the team has looked at it:
 *
 *   request()  the member asks: place, level, designation, a note. It waits for the team (admin bell and menu)
 *   accept()   the team approves it and sets the fee (suggested: the level's price, less what their current level cost).
 *              No fee: the upgrade is done at once
 *   pay()      the member pays that fee; points may pay part of it (held until the payment finishes)
 *   markPaid() the money is in (browser, webhook, or the team recording an offline payment): the upgrade is done
 *   decline()  the team says no, at any step; anything paid goes back
 *
 * Requests made the old way (paid before the team saw them) still wait in pending_approval for approve().
 * The levels, their order and prices are the admin's (app_settings 'member_levels').
 */

const SETTINGS_KEY = "member_levels";
export const PAYMENT_PURPOSE_UPGRADE = "member_upgrade";
const APP = "shyam_jagat";

/** Biggest first. The admin may rename them, change prices, switch them off, or add more. */
export const DEFAULT_LEVELS = [
  { key: "national", name: "National Member", hindi: "राष्ट्रीय सदस्य", price: 101000, enabled: true },
  { key: "state", name: "State Member", hindi: "प्रदेश सदस्य", price: 51000, enabled: true },
  { key: "district", name: "District Member", hindi: "जिला सदस्य", price: 31000, enabled: true },
  { key: "town", name: "Town Member", hindi: "नगर सदस्य", price: 21000, enabled: true },
  { key: "sector", name: "Sector Member", hindi: "सेक्टर सदस्य", price: 11000, enabled: true },
  { key: "society", name: "Society Member", hindi: "सोसाइटी सदस्य", price: 5100, enabled: true },
  { key: "colony", name: "Colony Member", hindi: "कॉलोनी सदस्य", price: 3100, enabled: true },
  { key: "village", name: "Village Member", hindi: "ग्राम सदस्य", price: 1100, enabled: true },
  // two teams outside India's tree. Last, so joining one never replaces a level held in it; their fees are the admin's to set
  { key: "management", name: "Management Member", hindi: "प्रबंधन सदस्य", price: 0, enabled: true },
  { key: "international", name: "International Member", hindi: "अंतर्राष्ट्रीय सदस्य", price: 0, enabled: true },
];

/** Levels with a team of their own (its places and posts are kept in that team); every other level is in the National team. */
const OWN_TEAM = ["management", "international"];
/** Teams that are announced but cannot be asked for yet. Empty this list to open them. */
const COMING_SOON = ["management", "international"];
const teamOf = (levelKey) => (OWN_TEAM.includes(levelKey) ? levelKey : "national");

/** The posts a member can ask for, in any team and at any place (the same list everywhere for now). */
export const DESIGNATIONS = ["President", "Vice President", "General Secretary", "Secretary", "Treasurer", "Member"];
/** A level with its own list of posts goes here, e.g. { village: ["President", "Secretary", "Member"] }. The rest use DESIGNATIONS. */
const DESIGNATIONS_BY_LEVEL = {};
const designationsFor = (levelKey) => DESIGNATIONS_BY_LEVEL[levelKey] ?? DESIGNATIONS;
/** The kinds of body each level's posts are for, as the Teams page names them (a designation for "any kind" suits every level). */
const LEVEL_TYPES = {
  national: ["Country"],
  state: ["State", "Union Territory"],
  district: ["District"],
  town: ["City", "Town", "Tehsil"],
  sector: ["Sector", "Colony", "Society", "Locality"],
  colony: ["Sector", "Colony", "Society", "Locality"],
  society: ["Sector", "Colony", "Society", "Locality"],
  village: ["Village"],
  management: ["Management", "Department"],
  international: ["International", "Country"],
};

/**
 * The posts a member may ask for at each level, from the designations the admin keeps on the Teams page: those switched on,
 * in the level's team, and for any kind of body or for the level's kind. A level the admin has set nothing for keeps the
 * usual list.
 */
export async function designationsByLevel(levels) {
  const rows = await sql(`SELECT name, teams, body_types FROM designations WHERE is_active ORDER BY rank, lower(name)`).catch(() => []);
  const out = {};
  for (const level of levels) {
    const team = teamOf(level.key);
    const types = LEVEL_TYPES[level.key] ?? [];
    const names = rows
      .filter((r) => (r.teams ?? []).includes(team) && (!(r.body_types ?? []).length || r.body_types.some((t) => types.includes(t))))
      .map((r) => r.name)
      .filter((name) => name !== OTHER_DESIGNATION);
    out[level.key] = names.length ? [...new Set(names)] : designationsFor(level.key);
  }
  return out;
}

/** Choosing this lets the member write the post they want; the team decides. */
export const OTHER_DESIGNATION = "Other";

/** How many places a level needs named, from the state down ("Rajasthan › Sikar › Reengus" is three). */
const PLACES_NEEDED = { international: 1, state: 1, district: 2, town: 3, village: 3, sector: 4, colony: 4, society: 4 };
const placesIn = (area) => (area && area !== "India" ? area.split("›").map((n) => n.trim()).filter(Boolean) : []);

/** Whether the database keeps application answers yet (migration 079). Once it does, it is not asked again. */
let keepsApplications = false;
async function canKeepApplications() {
  if (keepsApplications) return true;
  const rows = await sql(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'member_upgrades' AND column_name = 'application'`).catch(() => []);
  return (keepsApplications = rows.length > 0);
}

const isMissing = (error) => error?.code === "42P01" || error?.code === "42703";

/** The levels, biggest first, each with its rank (1 = the biggest). */
export async function readLevels() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [SETTINGS_KEY]).catch(() => []);
  const list = Array.isArray(row?.value?.levels) && row.value.levels.length ? row.value.levels : DEFAULT_LEVELS;
  // levels saved before these teams could be asked for: they are added (the admin closes one by switching it off)
  const added = DEFAULT_LEVELS.filter((d) => OWN_TEAM.includes(d.key) && !list.some((l) => l.key === d.key));
  return [...list, ...added].map((l, i) => ({
    key: String(l.key),
    name: String(l.name),
    hindi: l.hindi ? String(l.hindi) : null,
    price: Math.max(0, Math.floor(Number(l.price) || 0)),
    enabled: l.enabled !== false,
    description: l.description ? String(l.description) : null,
    rank: i + 1,
  }));
}

export async function saveLevels(levels, adminId) {
  const keys = new Set();
  for (const l of levels) {
    if (keys.has(l.key)) throw ApiError.badRequest(`Two levels have the key "${l.key}".`);
    keys.add(l.key);
  }
  const value = { levels: levels.map(({ key, name, hindi, price, enabled, description }) => ({ key, name, hindi: hindi || null, price, enabled, description: description || null })) };
  await sql(
    `INSERT INTO app_settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [SETTINGS_KEY, JSON.stringify(value), adminId],
  );
  await sql(
    `INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'upgrades.levels', 'settings', NULL, $2::jsonb)`,
    [adminId, JSON.stringify(value)],
  ).catch(() => {});
  return readLevels();
}

const levelOf = (levels, key) => levels.find((l) => l.key === key) ?? null;

/** What a person's current level is worth towards a bigger one: what they paid for it (its price when approved). */
async function creditFor(userId) {
  const [row] = await sql(
    `SELECT u.member_level, (SELECT amount + credit FROM member_upgrades m WHERE m.user_id = u.id AND m.status = 'approved' AND m.level_key = u.member_level ORDER BY decided_at DESC LIMIT 1) AS paid
       FROM users u WHERE u.id = $1`,
    [userId],
  );
  return { current: row?.member_level ?? null, credit: Number(row?.paid ?? 0) };
}

const publicRow = (row) => {
  const r = rowToEntity(row);
  return {
    id: r.id,
    designation: r.designation ?? null,
    acceptedAt: r.acceptedAt ?? null,
    level: r.levelKey,
    levelName: r.levelName,
    fromLevel: r.fromLevel,
    area: r.area,
    note: r.note,
    application: r.application ?? null,
    // the team has marked a new request as being looked at: the person sees "Under review"
    underReviewAt: r.application?.underReviewAt ?? null,
    price: r.price,
    credit: r.credit,
    amount: r.amount,
    points: r.pointsRedeemed,
    discount: Number(r.pointsDiscount),
    payable: Number(r.payable),
    status: r.status,
    payMethod: r.payMethod,
    orderId: r.razorpayOrderId,
    paidAt: r.paidAt,
    refundStatus: r.refundStatus,
    refundedAmount: Number(r.refundedAmount ?? 0),
    adminNote: r.adminNote,
    decidedAt: r.decidedAt,
    createdAt: r.createdAt,
  };
};

/** The person's level, the levels they can move up to (with what each would cost them), and their requests. */
export async function myUpgrades(userId) {
  const levels = await readLevels();
  await ensurePlaced(userId);
  try {
    const { current, credit } = await creditFor(userId);
    const now = levelOf(levels, current);
    const rows = await sql(`SELECT * FROM member_upgrades WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [userId]);
    return {
      current: now ? { key: now.key, name: now.name, hindi: now.hindi } : current ? { key: current, name: current, hindi: null } : null,
      credit,
      paymentsPaused: env.paymentsPaused,
      designations: DESIGNATIONS,
      designationsByLevel: await designationsByLevel(levels),
      // the website sends the full application form (and "Other" posts) only when it can be kept
      applicationForm: await canKeepApplications(),
      term: await termOf(userId),
      levels: levels
        .filter((l) => l.enabled)
        .map((l) => ({ ...l, amount: now && l.rank < now.rank ? Math.max(0, l.price - credit) : l.price, available: true })),
      requests: rows.map(publicRow),
      open: rows.map(publicRow).find((r) => OPEN.includes(r.status)) ?? null,
    };
  } catch (error) {
    if (!isMissing(error)) throw error;
    return { current: null, credit: 0, paymentsPaused: env.paymentsPaused, designations: DESIGNATIONS, levels: levels.filter((l) => l.enabled).map((l) => ({ ...l, amount: l.price, available: true })), requests: [], open: null, unavailable: true };
  }
}

async function audit(actorId, action, entityId, detail) {
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'member_upgrade', $3, $4::jsonb)`, [
    actorId,
    action,
    entityId,
    JSON.stringify(detail ?? {}),
  ]).catch(() => {});
}

const OPEN = ["requested", "pending_payment", "pending_approval"];

/** How long a post from an upgrade lasts; no other upgrade can be asked for in that time. */
export const TERM_MONTHS = 12;

/**
 * The post they hold now from an upgrade, while its term runs (a year from when it was done): null when there is none. During
 * the term they cannot ask for another upgrade.
 */
export async function termOf(userId) {
  const [row] = await sql(
    `SELECT id, designation, level_name, area, COALESCE(decided_at, accepted_at, updated_at) AS since,
            COALESCE(decided_at, accepted_at, updated_at) + make_interval(months => $2::int) AS until
       FROM member_upgrades
      WHERE user_id = $1 AND status = 'approved' AND COALESCE(decided_at, accepted_at, updated_at) + make_interval(months => $2::int) > NOW()
      ORDER BY COALESCE(decided_at, accepted_at, updated_at) DESC LIMIT 1`,
    [userId, TERM_MONTHS],
  ).catch(() => []);
  return row ? { id: row.id, designation: row.designation ?? null, levelName: row.level_name, area: row.area ?? null, since: row.since, until: row.until } : null;
}

/**
 * The team body a request's place stands for (the same one {@link placeInTeam} appoints them in), or null when the team has
 * no such place yet (then no one holds a post there). Nothing is added.
 */
async function bodyForPlace(levelKey, area) {
  const team = teamOf(levelKey);
  const [root] = await sql(`SELECT id FROM org_bodies WHERE team = $1 AND parent_id IS NULL`, [team]);
  if (!root) return null;
  let parent = root.id;
  for (const name of placesIn(area).slice(0, 5)) {
    const [body] = await sql(`SELECT id FROM org_bodies WHERE parent_id = $1 AND team = $3 AND lower(name) = lower($2)`, [parent, name, team]);
    if (!body) return null;
    parent = body.id;
  }
  return parent;
}

/**
 * The posts at a place for a level, as the application form offers them, each with how many may hold it there (`vacancies`,
 * null = no limit), how many places are left, whether it is full, and who holds it now. A full post cannot be asked for.
 * Posts are matched by name at that very place, whatever levels the admin opened them for (the form may offer the usual list
 * at a level the admin set nothing for, and people may hold a post there all the same), so it works at every level.
 */
export async function seatsFor(levelKey, area) {
  const levels = await readLevels();
  const level = levelOf(levels, levelKey);
  if (!level) throw ApiError.badRequest("Choose a team.");
  const names = (await designationsByLevel([level]))[level.key];
  const lower = names.map((n) => n.toLowerCase());
  const bodyId = await bodyForPlace(level.key, area).catch(() => null);
  const [limits, taken, holders] = await Promise.all([
    sql(`SELECT lower(name) AS key, vacancies FROM designations WHERE lower(name) = ANY($1::text[])`, [lower]).catch(() => []),
    bodyId
      ? sql(
          `SELECT lower(d.name) AS key, COUNT(*)::int AS n FROM team_appointments a JOIN designations d ON d.id = a.designation_id
            WHERE a.body_id = $1 AND a.status = ANY($2::text[]) AND lower(d.name) = ANY($3::text[]) GROUP BY lower(d.name)`,
          [bodyId, ["pending_payment", "pending_approval", "approved"], lower],
        ).catch(() => [])
      : [],
    bodyId
      ? sql(
          `SELECT lower(d.name) AS key, u.id, u.full_name, u.avatar_url
             FROM team_appointments a JOIN designations d ON d.id = a.designation_id JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL
            WHERE a.body_id = $1 AND a.status = 'approved' AND lower(d.name) = ANY($2::text[])
            ORDER BY a.created_at`,
          [bodyId, lower],
        ).catch(() => [])
      : [],
  ]);
  const limitOf = new Map(limits.map((r) => [r.key, r.vacancies ?? null]));
  const takenOf = new Map(taken.map((r) => [r.key, r.n]));
  const holdersOf = new Map();
  for (const h of holders) {
    const list = holdersOf.get(h.key) ?? [];
    if (!list.some((x) => x.id === h.id) && list.length < 12) list.push({ id: h.id, name: h.full_name, photoUrl: h.avatar_url ?? null });
    holdersOf.set(h.key, list);
  }
  return names.map((name) => {
    const key = name.toLowerCase();
    const vacancies = limitOf.get(key) ?? null;
    const seatsLeft = vacancies == null ? null : Math.max(0, vacancies - (takenOf.get(key) ?? 0));
    return { name, vacancies, seatsLeft, full: seatsLeft === 0, holders: holdersOf.get(key) ?? [] };
  });
}

/**
 * A member asks to serve at a place, as a designation. Nothing is paid yet: the team looks at it first and sets the fee.
 * The price and credit are kept as the team's suggestion (the level's price, less what their current level cost when this
 * is a bigger level than the one they hold).
 */
export async function request(user, { level: key, area, designation: asked, otherDesignation, note, application }) {
  const levels = await readLevels();
  const level = levelOf(levels, key);
  if (!level || !level.enabled) throw ApiError.badRequest("This level is not open just now.");
  if (COMING_SOON.includes(level.key)) throw ApiError.badRequest("This team is coming soon. Please choose another team for now.");
  const other = asked === OTHER_DESIGNATION;
  if (!other && !(await designationsByLevel([level]))[level.key].includes(asked)) throw ApiError.badRequest("Choose a designation.");
  if (other && !otherDesignation) throw ApiError.badRequest("Write the designation you would like.");
  if (placesIn(area).length < (PLACES_NEEDED[level.key] ?? 0)) throw ApiError.badRequest("Choose the complete place where you will serve.");
  if (!other) {
    const seat = (await seatsFor(level.key, area)).find((d) => d.name === asked);
    if (seat?.full) {
      const who = seat.holders.map((h) => h.name).slice(0, 3).join(", ");
      throw ApiError.conflict(`${asked} is already filled here${who ? ` (${who})` : ""}. Please choose another designation.`);
    }
  }
  if ((other || application) && !(await canKeepApplications())) throw ApiError.badRequest("The application form is being updated. Please try again a little later.");
  const designation = other ? otherDesignation : asked;
  const term = await termOf(user.id);
  if (term) {
    throw ApiError.conflict(
      `You serve as ${term.designation && term.designation !== "Member" ? `${term.designation}, ` : ""}${term.levelName} until ${new Date(term.until).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" })}. You can ask for another upgrade after that.`,
    );
  }
  const [open] = await sql(`SELECT status FROM member_upgrades WHERE user_id = $1 AND status = ANY($2::text[])`, [user.id, OPEN]);
  if (open) {
    throw ApiError.conflict(
      open.status === "requested"
        ? "Your earlier request is with the team. You can send another once it is decided, or cancel it first."
        : open.status === "pending_payment"
          ? "Your earlier request was approved and is waiting for its fee. Pay it or cancel it before asking again."
          : "Your earlier upgrade is waiting for the team's approval. You can ask for another once it is decided.",
    );
  }
  const { current, credit: paid } = await creditFor(user.id);
  const now = levelOf(levels, current);
  const credit = now && level.rank < now.rank ? Math.min(paid, level.price) : 0;
  const values = [user.id, level.key, level.name, current, area || null, designation, note || null, level.price, credit, env.paymentsPaused ? "offline" : "online"];
  const answers = application || other ? JSON.stringify({ ...application, requestedDesignation: designation, otherDesignation: other }) : null;
  const [row] = await sql(
    `INSERT INTO member_upgrades (user_id, level_key, level_name, from_level, area, designation, note, price, credit, amount, payable, status, pay_method${answers ? ", application" : ""})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, 'requested', $10${answers ? ", $11::jsonb" : ""}) RETURNING *`,
    answers ? [...values, answers] : values,
  ).catch((error) => {
    // two sent at the same moment: only one can be open
    if (error?.code === "23505") throw ApiError.conflict("Your request is already with the team.");
    throw error;
  });
  await audit(user.id, "upgrade.request", row.id, { level: level.key, designation, area: area || null });
  return publicRow(row);
}

/**
 * The member pays the fee the team set. Online: a Razorpay order for what is left after points (held until the payment
 * finishes); a new attempt replaces an unfinished one. While online payment is paused the team collects it offline.
 */
export async function pay(user, id, { points }) {
  const [row] = await sql(`SELECT * FROM member_upgrades WHERE id = $1 AND user_id = $2`, [id, user.id]);
  if (!row) throw ApiError.notFound("Request not found.");
  if (row.status !== "pending_payment" || !row.accepted_at) throw ApiError.badRequest("This request is not waiting for a payment.");
  const amount = Number(row.amount);
  // an earlier attempt's held points are let go before a new one
  if (row.razorpay_order_id) await releasePoints("upgrade", row.razorpay_order_id);

  if (env.paymentsPaused) {
    if (points) throw ApiError.badRequest("Points can be used when paying online. Online payment is paused just now: the team will collect the fee.");
    const [r] = await sql(
      `UPDATE member_upgrades SET pay_method = 'offline', razorpay_order_id = NULL, points_redeemed = 0, points_discount = 0, payable = amount
        WHERE id = $1 AND status = 'pending_payment' RETURNING *`,
      [id],
    );
    return { request: publicRow(r ?? row), checkout: null };
  }

  const plan = await planPayment(user, "upgrade", amount, points);
  const payable = plan ? plan.payable : amount;
  const rz = await createRazorpayOrder({
    amountInPaise: Math.round(payable * 100),
    receipt: `SJ-UPG-${user.id.slice(0, 8)}-${Date.now()}`,
    notes: {
      app: APP,
      purpose: PAYMENT_PURPOSE_UPGRADE,
      user_id: user.id,
      level: row.level_key,
      ...(plan ? { amount: String(amount), points: String(plan.points), points_discount: String(plan.discount) } : {}),
    },
  });
  if (plan) await reservePoints(user.id, "upgrade", rz.id, plan);
  let updated;
  try {
    [updated] = await sql(
      `UPDATE member_upgrades SET pay_method = 'online', razorpay_order_id = $2, points_redeemed = $3, points_discount = $4, payable = $5, failure_reason = NULL
        WHERE id = $1 AND status = 'pending_payment' RETURNING *`,
      [id, rz.id, plan?.points ?? 0, plan?.discount ?? 0, payable],
    );
    if (!updated) throw ApiError.conflict("This request changed a moment ago. Please refresh.");
  } catch (error) {
    if (plan) await releasePoints("upgrade", rz.id);
    throw error;
  }
  return {
    request: publicRow(updated),
    checkout: {
      orderId: rz.id,
      amount: rz.amount,
      currency: rz.currency,
      keyId: env.razorpay.keyId,
      label: `${row.level_name} upgrade`,
      prefill: { name: user.fullName, email: user.email, contact: user.mobile },
      price: amount,
      points: plan?.points ?? 0,
      discount: plan?.discount ?? 0,
      payable,
    },
  };
}

/**
 * While online payment is paused, a member whose request was approved may go ahead without paying: the upgrade is done now
 * and the fee stays on the request for the team to collect later (it is not counted as collected).
 */
export async function skipPayment(userId, id) {
  if (!env.paymentsPaused) throw ApiError.badRequest("Online payment is open: please pay the fee to complete it.");
  const [row] = await sql(
    `UPDATE member_upgrades
        SET status = 'approved', pay_method = 'offline', offline_reference = 'Payment skipped for now (online payment paused)',
            points_redeemed = 0, points_discount = 0, payable = amount, decided_at = NOW(), decided_by = accepted_by
      WHERE id = $1 AND user_id = $2 AND status = 'pending_payment' AND accepted_at IS NOT NULL AND razorpay_order_id IS NULL RETURNING *`,
    [id, userId],
  );
  if (!row) throw ApiError.badRequest("This request is not waiting for a payment.");
  await audit(userId, "upgrade.skip_payment", row.id, { amount: Number(row.amount) });
  await complete(row);
  return publicRow(row);
}

/** The person's level moves up to the one they were approved for (never down: a smaller level keeps the bigger one). */
async function applyLevel(row) {
  const levels = await readLevels();
  const next = levelOf(levels, row.level_key);
  const [u] = await sql(`SELECT member_level FROM users WHERE id = $1`, [row.user_id]);
  const now = levelOf(levels, u?.member_level);
  if (!u?.member_level || !now || (next && next.rank < now.rank)) {
    await sql(`UPDATE users SET member_level = $2, member_level_at = NOW() WHERE id = $1`, [row.user_id, row.level_key]);
  }
}

const postOf = (row) => `${row.designation && row.designation !== "Member" ? `${row.designation}, ` : ""}${row.level_name}${row.area ? ` (${row.area})` : ""}`;

/** The kind of body each step of a place is, by its depth (state › district › city or tehsil › ...) and the level asked for. */
function bodyTypes(depth, levelKey) {
  if (levelKey === "international") return ["Country", "State", "City", "Locality", "Locality"].slice(0, depth);
  const rural = levelKey === "village";
  // a village named straight under its district (not in the government's list, so its tehsil is not known)
  if (rural && depth === 3) return ["State", "District", "Village"];
  return ["State", "District", rural ? "Tehsil" : "City", rural ? "Village" : "Sector", levelKey === "society" ? "Society" : "Locality"].slice(0, depth);
}

/**
 * The member takes their post in their team: the bodies for their place are found (or added, from the team's top down) and
 * they are appointed there with their designation, approved and shown in the team directory, on their profile and card.
 * The fee was settled through the upgrade, so the post is marked complimentary in the team's own fee ledger (it is never
 * charged twice). Never stops the upgrade itself.
 */
export async function placeInTeam(row) {
  try {
    const team = teamOf(row.level_key);
    const [root] = await sql(`SELECT id FROM org_bodies WHERE team = $1 AND parent_id IS NULL`, [team]);
    if (!root) return;
    const names = row.area && row.area !== "India" ? row.area.split("›").map((n) => n.trim()).filter(Boolean).slice(0, 5) : [];
    const types = bodyTypes(names.length, row.level_key);
    let parent = root.id;
    for (const [i, name] of names.entries()) {
      const find = () => sql(`SELECT id FROM org_bodies WHERE parent_id = $1 AND team = $3 AND lower(name) = lower($2)`, [parent, name, team]);
      let [body] = await find();
      if (!body) {
        await sql(`INSERT INTO org_bodies (team, parent_id, name, type) VALUES ($4, $1, $2, $3) ON CONFLICT DO NOTHING`, [parent, name.slice(0, 160), types[i], team]);
        [body] = await find();
      }
      if (!body) return;
      parent = body.id;
    }
    const title = row.designation || "Member";
    const findDesignation = () => sql(`SELECT id FROM designations WHERE lower(name) = lower($1)`, [title]);
    let [designation] = await findDesignation();
    if (!designation) {
      await sql(`INSERT INTO designations (name, teams, rank, requires_approval) VALUES ($1, $3::jsonb, $2, TRUE) ON CONFLICT DO NOTHING`, [title, 10 + (DESIGNATIONS.includes(title) ? DESIGNATIONS.indexOf(title) : DESIGNATIONS.length), JSON.stringify([team])]);
      [designation] = await findDesignation();
    }
    if (!designation) return;
    await sql(
      `INSERT INTO team_appointments (user_id, body_id, designation_id, team, status, is_public, source, complimentary, complimentary_reason, note, admin_note, decided_by, decided_at, valid_until, history)
       VALUES ($1, $2, $3, $10, 'approved', TRUE, 'admin', TRUE, 'Settled through the membership upgrade', $4, $5, $6, NOW(),
               COALESCE($8::timestamptz, NOW()) + make_interval(months => $9::int), $7::jsonb)
       ON CONFLICT DO NOTHING`,
      [
        row.user_id,
        parent,
        designation.id,
        row.note ?? null,
        `Membership upgrade: ${row.level_name}`,
        row.accepted_by ?? row.decided_by ?? null,
        JSON.stringify([{ at: new Date().toISOString(), by: "admin", action: "approved", via: "member_upgrade", upgradeId: row.id }]),
        row.decided_at ?? null,
        TERM_MONTHS,
        team,
      ],
    );
    await Promise.all([rebuildAllocations(row.user_id).catch((e) => console.error("[allocations]", e.message)), syncTeamCertificates(row.user_id)]);
  } catch (error) {
    console.error("[upgrade → team]", error.message);
  }
}

/**
 * Upgrades that were done before posts were made from them (or whose post could not be made then) get their post now, while
 * their term runs. Safe to call often: an upgrade that already has its post is left alone.
 */
export async function ensurePlaced(userId) {
  try {
    const rows = await sql(
      `SELECT m.* FROM member_upgrades m
        WHERE m.user_id = $1 AND m.status = 'approved'
          AND COALESCE(m.decided_at, m.accepted_at, m.updated_at) + make_interval(months => $2::int) > NOW()
          AND NOT EXISTS (SELECT 1 FROM team_appointments a WHERE a.user_id = m.user_id AND a.history @> jsonb_build_array(jsonb_build_object('upgradeId', m.id::text)))`,
      [userId, TERM_MONTHS],
    );
    for (const row of rows) await placeInTeam(row);
  } catch (error) {
    if (!isMissing(error)) console.error("[upgrade → team backfill]", error.message);
  }
}

/** The upgrade is done (approved and paid, or approved with no fee): their level changes, they take their post, and are told. */
async function complete(row) {
  await applyLevel(row);
  await placeInTeam(row);
  await NotificationModel.notify(row.user_id, {
    kind: "success",
    category: "system",
    title: `You are now ${row.designation && row.designation !== "Member" ? `${row.designation}, ` : "a "}${row.level_name}`,
    message: `Your request to serve as ${postOf(row)} is complete. Jai Shri Shyam!`,
    link: "/profile#upgrade",
    dedupeKey: `upgrade-approved:${row.id}`,
  });
}

/**
 * The team approves a request and sets its fee (what the member will pay; points can pay part of it). With no fee the
 * upgrade is done at once; otherwise the member is told to pay.
 */
export async function accept(id, adminId, { amount, note, designation }) {
  const fee = Math.max(0, Math.floor(Number(amount) || 0));
  const [row] = await sql(
    `UPDATE member_upgrades
        SET status = CASE WHEN $3::int = 0 THEN 'approved' ELSE 'pending_payment' END,
            amount = $3::int, payable = $3::int, points_redeemed = 0, points_discount = 0,
            accepted_at = NOW(), accepted_by = $2, admin_note = $4, designation = COALESCE($5, designation),
            paid_at = CASE WHEN $3::int = 0 THEN NOW() ELSE NULL END,
            decided_by = CASE WHEN $3::int = 0 THEN $2::uuid ELSE NULL END,
            decided_at = CASE WHEN $3::int = 0 THEN NOW() ELSE NULL END
      WHERE id = $1 AND status = 'requested' RETURNING *`,
    [id, adminId, fee, note || null, designation || null],
  );
  if (!row) throw ApiError.badRequest("Only a new request can be approved here. Please refresh.");
  await audit(adminId, "upgrade.accept", row.id, { level: row.level_key, designation: row.designation, fee, user: row.user_id });
  if (fee === 0) {
    await complete(row);
  } else {
    await NotificationModel.notify(row.user_id, {
      kind: "success",
      category: "payment",
      title: "Your request was approved",
      message: `The team approved you as ${postOf(row)}. Pay the fee of ₹${fee.toLocaleString("en-IN")} to complete it${env.paymentsPaused ? ": the team will contact you to collect it" : ""}.${note ? ` ${note}` : ""}`,
      link: "/profile#upgrade",
      dedupeKey: `upgrade-accepted:${row.id}`,
    });
  }
  return publicRow(row);
}

/**
 * The money for an upgrade is in. Idempotent: the browser and the webhook may both report it. A request the team already
 * approved is done now; an old one (paid before the team saw it) waits for approve().
 */
export async function markPaid(orderId, paymentId) {
  const [row] = await sql(
    `UPDATE member_upgrades
        SET status = CASE WHEN accepted_at IS NOT NULL THEN 'approved' ELSE 'pending_approval' END,
            decided_at = CASE WHEN accepted_at IS NOT NULL THEN NOW() ELSE decided_at END,
            decided_by = CASE WHEN accepted_at IS NOT NULL THEN accepted_by ELSE decided_by END,
            razorpay_payment_id = COALESCE($2, razorpay_payment_id), paid_at = COALESCE(paid_at, NOW()), failure_reason = NULL
      WHERE razorpay_order_id = $1 AND status IN ('pending_payment', 'cancelled') RETURNING *`,
    [orderId, paymentId ?? null],
  );
  if (!row) return null;
  if (row.points_redeemed > 0) await confirmPoints("upgrade", orderId);
  if (row.status === "approved") {
    await complete(row);
    return publicRow(row);
  }
  await NotificationModel.notify(row.user_id, {
    kind: "success",
    category: "payment",
    title: "Upgrade payment received",
    message: `We received your payment for ${row.level_name}. The team will look at your request and let you know. Your level changes once it is approved.`,
    link: "/profile#upgrade",
    dedupeKey: `upgrade-paid:${row.id}`,
  });
  return publicRow(row);
}

/** A payment attempt failed: the held points are free again; the request stays open so they can try again. */
export async function markFailed(orderId, reason) {
  await sql(`UPDATE member_upgrades SET failure_reason = $2 WHERE razorpay_order_id = $1 AND status = 'pending_payment'`, [orderId, reason ?? "Payment failed"]);
  await releasePoints("upgrade", orderId);
}

/** The browser says Razorpay Checkout finished: check the signature and Razorpay's own word before counting it. */
export async function verify(userId, { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature }) {
  const [row] = await sql(`SELECT * FROM member_upgrades WHERE razorpay_order_id = $1 AND user_id = $2`, [orderId, userId]);
  if (!row) throw ApiError.notFound("Upgrade not found.");
  if (!verifyPaymentSignature({ orderId, paymentId, signature })) {
    await markFailed(orderId, "Signature mismatch");
    throw ApiError.badRequest("The payment could not be verified.");
  }
  const check = await confirmPayment({ orderId, paymentId, amountInPaise: Math.round(Number(row.payable) * 100) });
  if (check.state === "mismatch") {
    await markFailed(orderId, "Payment did not match the order");
    throw ApiError.badRequest("The payment could not be verified.");
  }
  if (check.state !== "captured") return { confirming: true, request: publicRow(row) };
  return { confirming: false, request: (await markPaid(orderId, paymentId)) ?? publicRow(row) };
}

/** They drop a request they have not paid for (its held points are let go). */
export async function cancel(userId, id) {
  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'cancelled', failure_reason = 'Cancelled by the member' WHERE id = $1 AND user_id = $2 AND status IN ('requested', 'pending_payment') RETURNING *`,
    [id, userId],
  );
  if (!row) throw ApiError.badRequest("Only a request that has not been paid for can be cancelled.");
  if (row.razorpay_order_id) await releasePoints("upgrade", row.razorpay_order_id);
  return publicRow(row);
}

/* ───────── The team ───────── */

export async function adminList({ status = null, limit = 100 } = {}) {
  const rows = await sql(
    `SELECT m.*, u.full_name, u.email, u.mobile, u.avatar_url, d.full_name AS decided_by_name
       FROM member_upgrades m JOIN users u ON u.id = m.user_id LEFT JOIN users d ON d.id = m.decided_by
      WHERE ($1::text IS NULL OR m.status = $1)
      ORDER BY CASE m.status WHEN 'requested' THEN 0 WHEN 'pending_approval' THEN 1 WHEN 'pending_payment' THEN 2 ELSE 3 END, m.created_at DESC
      LIMIT ${Math.min(500, Number(limit) || 100)}`,
    [status],
  );
  const [counts] = await sql(
    `SELECT COUNT(*) FILTER (WHERE status = 'requested')::int AS requested,
            COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approval,
            COUNT(*) FILTER (WHERE status = 'pending_payment')::int AS pending_payment,
            COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
            COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
            COALESCE(SUM(payable) FILTER (WHERE status = 'approved' AND paid_at IS NOT NULL), 0)::float AS collected,
            COALESCE(SUM(amount) FILTER (WHERE status = 'approved' AND paid_at IS NULL), 0)::float AS to_collect,
            COALESCE(SUM(points_redeemed) FILTER (WHERE status = 'approved'), 0)::int AS points
       FROM member_upgrades`,
  );
  return {
    counts: { requested: counts.requested, pendingApproval: counts.pending_approval, pendingPayment: counts.pending_payment, approved: counts.approved, rejected: counts.rejected, collected: counts.collected, toCollect: counts.to_collect, points: counts.points },
    items: rows.map((r) => ({
      ...publicRow(r),
      suggested: Math.max(0, Number(r.price) - Number(r.credit)),
      user: { id: r.user_id, name: r.full_name, email: r.email, mobile: r.mobile, avatarUrl: r.avatar_url },
      decidedBy: r.decided_by_name,
      paymentId: r.razorpay_payment_id,
      offlineReference: r.offline_reference,
      failureReason: r.failure_reason,
    })),
  };
}

/**
 * The team marks a new request as under review (or takes the mark off), so the person can see it is being looked at. The mark
 * is kept with the request's answers (no new column); the person is told when it is put on.
 */
export async function setUnderReview(id, adminId, on) {
  const [row] = await sql(
    `UPDATE member_upgrades
        SET application = CASE WHEN $2::boolean THEN COALESCE(application, '{}'::jsonb) || jsonb_build_object('underReviewAt', NOW())
                               ELSE COALESCE(application, '{}'::jsonb) - 'underReviewAt' END
      WHERE id = $1 AND status = 'requested' RETURNING *`,
    [id, on],
  );
  if (!row) throw ApiError.badRequest("Only a new request can be marked as under review.");
  await audit(adminId, on ? "upgrade.review" : "upgrade.review_off", row.id, { user: row.user_id });
  if (on) {
    await NotificationModel.notify(row.user_id, {
      kind: "info",
      category: "system",
      title: "Your Join Team request is under review",
      message: `Our team is looking at your request to serve as ${postOf(row)}. We will let you know soon.`,
      link: "/profile#upgrade",
      dedupeKey: `upgrade-review:${row.id}`,
    }).catch(() => {});
  }
  return publicRow(row);
}

/** The team says yes: only now does the person's level change. */
export async function approve(id, adminId, note) {
  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'approved', decided_by = $2, decided_at = NOW(), admin_note = $3
      WHERE id = $1 AND status = 'pending_approval' RETURNING *`,
    [id, adminId, note || null],
  );
  if (!row) throw ApiError.badRequest("Only a paid request waiting for approval can be approved.");
  await audit(adminId, "upgrade.approve", row.id, { level: row.level_key, user: row.user_id });
  await complete(row);
  return publicRow(row);
}

/**
 * The team says no. Whatever was paid goes back: the money through Razorpay (an offline payment is marked for the team to
 * return by hand) and every point used. The person's level does not change.
 */
export async function decline(id, adminId, reason) {
  const [before] = await sql(`SELECT * FROM member_upgrades WHERE id = $1`, [id]);
  if (!before || !OPEN.includes(before.status)) throw ApiError.badRequest("Only an open request can be declined.");

  // the money first: if Razorpay refuses, nothing changes and the team can try again
  let refundId = null;
  let refundStatus = null;
  let refunded = 0;
  const paid = before.status === "pending_approval" && Number(before.payable) > 0;
  if (paid && before.pay_method === "online" && before.razorpay_payment_id) {
    const isMock = /^pay_mock_/.test(before.razorpay_payment_id);
    if (!isMock) {
      const r = await refundRazorpayPayment({
        paymentId: before.razorpay_payment_id,
        amountInPaise: Math.round(Number(before.payable) * 100),
        notes: { app: APP, purpose: "member_upgrade_refund", reason: String(reason).slice(0, 200) },
        receipt: `SJ-UPR-${Date.now().toString(36)}`,
      });
      refundId = r.id;
      refundStatus = r.status;
    } else refundStatus = "processed";
    refunded = Number(before.payable);
  } else if (paid) {
    refundStatus = "manual"; // paid offline: the team returns it by hand
    refunded = Number(before.payable);
  }

  const [row] = await sql(
    `UPDATE member_upgrades SET status = 'rejected', decided_by = $2, decided_at = NOW(), admin_note = $3, refund_id = $4, refund_status = $5, refunded_amount = $6
      WHERE id = $1 AND status IN ('requested', 'pending_payment', 'pending_approval') RETURNING *`,
    [id, adminId, reason, refundId, refundStatus, refunded],
  );
  if (!row) throw ApiError.conflict("This request was decided a moment ago. Please refresh.");

  // the points: held ones are let go, spent ones come back
  let pointsBack = 0;
  if (row.razorpay_order_id && row.points_redeemed > 0) {
    await releasePoints("upgrade", row.razorpay_order_id);
    pointsBack = await refundPoints("upgrade", row.razorpay_order_id, 1, { reason: `Points given back: ${row.level_name} upgrade declined`, adminId });
  }
  await audit(adminId, "upgrade.decline", row.id, { reason, refundId, refundStatus, refunded, pointsBack });
  const parts = [
    refunded > 0 ? (refundStatus === "manual" ? `₹${refunded.toLocaleString("en-IN")} you paid will be returned to you by the team` : `₹${refunded.toLocaleString("en-IN")} is on its way back to you (5 to 7 working days)`) : null,
    row.points_redeemed > 0 ? `${row.points_redeemed} points are back in your wallet` : null,
  ].filter(Boolean);
  await NotificationModel.notify(row.user_id, {
    kind: "warning",
    category: "system",
    title: `Your request for ${row.designation && row.designation !== "Member" ? `${row.designation}, ` : ""}${row.level_name} was not approved`,
    message: `${reason}${parts.length ? ` ${parts.join(", and ")}.` : ""}`,
    link: "/profile#upgrade",
    dedupeKey: `upgrade-declined:${row.id}`,
  });
  return { ...publicRow(row), pointsBack };
}

/** The team collected the fee offline (while online payment is paused): the request goes to approval. */
export async function recordOffline(id, adminId, reference) {
  const [row] = await sql(
    `UPDATE member_upgrades
        SET status = CASE WHEN accepted_at IS NOT NULL THEN 'approved' ELSE 'pending_approval' END,
            decided_at = CASE WHEN accepted_at IS NOT NULL THEN NOW() ELSE decided_at END,
            decided_by = CASE WHEN accepted_at IS NOT NULL THEN $3::uuid ELSE decided_by END,
            pay_method = 'offline', paid_at = NOW(), offline_reference = $2,
            points_redeemed = 0, points_discount = 0, payable = amount
      WHERE id = $1 AND ((status = 'pending_payment' AND razorpay_order_id IS NULL) OR (status = 'approved' AND paid_at IS NULL AND accepted_at IS NOT NULL)) RETURNING *`,
    [id, reference, adminId],
  );
  if (!row) throw ApiError.badRequest("Only a request waiting for its fee, that the devotee has not started paying online, can be marked paid here.");
  await audit(adminId, "upgrade.record_payment", row.id, { reference, amount: Number(row.payable) });
  if (row.status === "approved") await complete(row);
  return publicRow(row);
}

/** For the admin bell and menu: how many requests wait for a decision (new ones, and old paid ones). */
export async function waitingCount() {
  const [row] = await sql(`SELECT COUNT(*)::int AS n FROM member_upgrades WHERE status IN ('requested', 'pending_approval')`).catch(() => [{ n: 0 }]);
  return row?.n ?? 0;
}

/** For the payment webhook: what an upgrade order must be paid (null = not an upgrade we know). */
export async function payableFor(orderId) {
  const [row] = await sql(`SELECT payable FROM member_upgrades WHERE razorpay_order_id = $1`, [orderId]).catch(() => []);
  return row ? Number(row.payable) : null;
}
