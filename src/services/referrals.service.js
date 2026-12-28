import { sql } from "../config/database.js";
import { ApiError } from "../utils/ApiError.js";
import { NotificationModel } from "../models/notification.model.js";
import { ReferralModel, REFERRAL_POINTS, isMissingSchema, normaliseCode, ownerIdOf } from "../models/referral.model.js";

/**
 * The referral network (migration 059). Each person has one referrer (the `referrals` table), so the people above someone form
 * a chain and the people below them a tree of any depth. Points are rows in `referral_ledger`, each with a unique key, so the
 * same thing never pays twice however often it is worked out. Before migration 059 every function falls back to the older
 * one-level referrals.
 */

const RULES_KEY = "referral_rules";

/** The main account's membership ID: it heads the foundation, so it is number one. */
export const MAIN_DEVOTEE_ID = "SJ-0001";
/**
 * A person's membership ID as their card shows it: "SJ-2026-00042" (the year they joined and their membership number), and
 * SJ-0001 for the main account. No number, no membership ID (the admin's own account has none). `row` has id, member_no and
 * created_at.
 */
export function membershipIdOf(row, mainId) {
  if (mainId && row.id === mainId) return MAIN_DEVOTEE_ID;
  return row.member_no ? `SJ-${new Date(row.created_at).getFullYear()}-${String(row.member_no).padStart(5, "0")}` : null;
}

/** The main account's id, for showing its membership ID (null when it cannot be read). */
export async function mainAccountIdNow() {
  return mainAccountId(await readRules()).catch(() => null);
}
/** A safety stop for walking the tree; no real network is this deep. */
const DEPTH = 10000;

/**
 * welcomePoints: every new account, with or without a code (someone who comes straight to the website gets only this).
 * referralBonusPoints: added on top for joining with someone's code (so a referred person gets 25 + 25 = 50).
 * levelPoints[0]: what the direct referrer (the code's owner) earns, 100. levelPoints[1] is what the person just above the owner
 * earns from the same join, [2] the next one up, and so on; deeperPoints is what every person further up earns, all the way to
 * the top, so nobody in the chain is left out. All whole points; each level earns the same or less than the one below it.
 * Only the people in the new member's own line of referrers above them are paid, never other branches.
 * rootUserId: the main (master) account, Shyam Jagat Foundation's own. It sits at the top of the whole tree: everyone who joined without
 * a code is placed directly under it, so every person is somewhere below it. null = the first full admin. It earns through the
 * chain like everyone else: the direct referrer's points for someone who used its code or joined without one, and the
 * upline points for people further down.
 * codeOffers: the "offer" numbers a member may put at the end of their code (at most 3, e.g. [100, 300]). Whoever joins with
 * ROHIT300 gets 300 points as their referral bonus instead of referralBonusPoints. A code may end in a number only if it is
 * one of these.
 */
export const DEFAULT_RULES = {
  welcomePoints: 25,
  referralBonusPoints: 25,
  levelPoints: [REFERRAL_POINTS],
  deeperPoints: 0,
  milestoneBasis: "network",
  rootUserId: null,
  codeOffers: [100, 300],
};

/** A percentage of the direct reward, as whole points (rules saved as percentages are turned into points once). */
const share = (direct, percent) => Math.round((direct * percent) / 100);
const percentOk = (n) => Number.isFinite(n) && n >= 0 && n <= 100;

/** The admin's offer numbers, cleaned: whole, positive, different, smallest first, at most 3. */
const cleanOffers = (list) =>
  Array.isArray(list) ? [...new Set(list.map((n) => Math.floor(Number(n))).filter((n) => Number.isInteger(n) && n > 0 && n <= 100000))].sort((a, b) => a - b).slice(0, 3) : null;

/** The number at the end of a code (ROHIT300 -> 300), or null. Only a number after at least two letters counts. */
export const trailingNumber = (code) => {
  const m = /^(?=(?:.*[A-Z]){2})[A-Z0-9]*[A-Z]([0-9]+)$/.exec(String(code ?? "").toUpperCase());
  return m && !m[1].startsWith("0") ? Number(m[1]) : null;
};

/** The offer a code carries while the admin runs it: ROHIT300 -> 300 when 300 is one of the offers; otherwise null. */
/** Offer codes (ROHIT300) are paused until phase two: no code carries an offer, and any code may end in a number. */
export const OFFERS_PAUSED = true;

export const offerOf = (code, rules) => {
  if (OFFERS_PAUSED) return null;
  const n = trailingNumber(code);
  return n !== null && (rules.codeOffers ?? []).includes(n) ? n : null;
};

/** Points a referral pays at `level` (1 = the code's owner, 2 = the person just above them ...). */
export const pointsAt = (rules, level) => (level <= rules.levelPoints.length ? rules.levelPoints[level - 1] ?? 0 : rules.deeperPoints);

export async function readRules() {
  const [row] = await sql(`SELECT value FROM app_settings WHERE key = $1`, [RULES_KEY]).catch(() => []);
  return rulesFrom(row?.value ?? {});
}

/** The rules from a stored value (anything missing takes its default), with the points per level worked out. Pure. */
export function rulesFrom(value) {
  const int = (n, fallback) => (Number.isInteger(n) && n >= 0 ? n : fallback);
  const whole = (n) => Math.max(0, Math.floor(Number(n) || 0));
  let levelPoints = Array.isArray(value.levelPoints) && value.levelPoints.length ? value.levelPoints.slice(0, 50).map(whole) : [...DEFAULT_RULES.levelPoints];
  let deeperPoints = whole(value.deeperPoints);
  // rules an earlier version saved as percentages of the direct reward become points here, once; saving again stores points
  if (Array.isArray(value.uplinePercents)) {
    const direct = levelPoints[0];
    const deeper = Number(value.deeperPercent);
    levelPoints = [direct, ...value.uplinePercents.map(Number).filter(percentOk).slice(0, 49).map((p) => share(direct, p))];
    deeperPoints = percentOk(deeper) ? share(direct, deeper) : 0;
  }
  const rules = {
    welcomePoints: int(value.welcomePoints, DEFAULT_RULES.welcomePoints),
    referralBonusPoints: int(value.referralBonusPoints, DEFAULT_RULES.referralBonusPoints),
    levelPoints,
    deeperPoints,
    milestoneBasis: value.milestoneBasis === "direct" ? "direct" : "network",
    rootUserId: typeof value.rootUserId === "string" && value.rootUserId ? value.rootUserId : null,
    codeOffers: cleanOffers(value.codeOffers) ?? DEFAULT_RULES.codeOffers,
  };
  // worked out, for the pages that show them: what a referred person gets in all
  return { ...rules, joinerPoints: rules.welcomePoints + rules.referralBonusPoints };
}

/**
 * The main account at the top of the tree: the one chosen in the rules while it is an active account (an admin, or the
 * foundation's own member account), otherwise the first full admin (one without a limited role). null when there is no admin at all.
 */
export async function mainAccountId(rules) {
  if (rules.rootUserId) {
    const [chosen] = await sql(`SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL AND is_blocked = FALSE`, [rules.rootUserId]);
    if (chosen) return chosen.id;
  }
  const [first] = await sql(
    `SELECT id FROM users
      WHERE role = 'admin' AND deleted_at IS NULL AND is_blocked = FALSE AND (to_jsonb(users) ->> 'admin_role_id') IS NULL
      ORDER BY created_at LIMIT 1`,
  );
  return first?.id ?? null;
}

/**
 * The welcome bonus for new accounts (newUserIds null = everyone still missing it). One row per person ("welcome:<id>").
 * The main account itself is not welcomed: it is the platform.
 */
export async function creditWelcome(newUserIds, rules) {
  if (!(rules.welcomePoints > 0)) return [];
  const root = await mainAccountId(rules);
  return sql(
    `INSERT INTO referral_ledger (user_id, kind, points, related_user_id, source_user_id, reason, credit_key)
     SELECT n.id, 'welcome', $1::int, n.id, (SELECT r.referrer_id FROM referrals r WHERE r.referred_user_id = n.id),
            'Welcome bonus for joining Shyam Jagat Foundation', 'welcome:' || n.id
       FROM users n
      WHERE n.deleted_at IS NULL AND n.is_blocked = FALSE AND n.id IS DISTINCT FROM $2::uuid
        AND ($3::uuid[] IS NULL OR n.id = ANY($3::uuid[]))
     ON CONFLICT (credit_key) DO NOTHING
     RETURNING user_id, points::float8 AS points`,
    [rules.welcomePoints, root, newUserIds],
  );
}

/**
 * A new account now exists (with or without a code): its welcome bonus, and the main account's points when no code was used. Called after
 * every way an account is made (after the code, if any, was used); a failure never stops the account.
 */
export async function welcomeToNetwork(userId) {
  try {
    const rules = await readRules();
    const [welcomed] = await creditWelcome([userId], rules);
    // joined without a code: the main account, directly above them, earns the direct referrer's points
    await creditChain([userId], rules);
    // a new person anywhere is one more in the main account's network: its rank may move up
    const main = await mainAccountId(rules);
    if (main) await awardMilestones([main], rules).catch((error) => {
      if (!isMissingSchema(error)) console.error("[referral] milestones:", error.message);
    });
    if (welcomed) {
      await NotificationModel.notify(userId, {
        kind: "success",
        category: "system",
        title: `Welcome! You earned ${welcomed.points} points`,
        message: "Your points are in your wallet. Use them for a discount on seva and other services. Jai Shri Shyam!",
        link: "/profile#points",
        dedupeKey: `welcome:${userId}`,
      }).catch(() => {});
    }
  } catch (error) {
    if (!isMissingSchema(error)) console.error("[referral] welcome:", error.message);
  }
}

export async function saveRules(rules, adminId) {
  // an older admin panel does not send the offers: keep the ones already set
  if (!Array.isArray(rules.codeOffers)) rules = { ...rules, codeOffers: (await readRules()).codeOffers };
  // an older admin panel sends percentages: turn them into points first, so what is stored is always whole points per level
  const { uplinePercents, deeperPercent, ...rest } = rules;
  const points = rulesFrom({ ...rest, uplinePercents, deeperPercent });
  rules = { ...rest, levelPoints: points.levelPoints, deeperPoints: points.deeperPoints };
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [RULES_KEY, JSON.stringify(rules), adminId],
  );
  await audit(adminId, "referral.rules", null, rules);
  return readRules();
}

async function audit(actorId, action, entityId, detail) {
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, $2, 'referral', $3, $4::jsonb)`, [
    actorId ?? null,
    action,
    entityId ?? null,
    JSON.stringify(detail ?? {}),
  ]).catch((error) => {
    if (!isMissingSchema(error)) console.error("[audit]", error.message);
  });
}

/** Rows that count towards a balance: a referral stops counting if the person who joined has left. */
export const COUNTED = `l.status = 'credited' AND (l.kind NOT IN ('referral', 'network') OR NOT EXISTS (SELECT 1 FROM deleted_users n WHERE n.id = l.related_user_id))`;

/**
 * Where points came from, as SUM/COUNT columns over referral_ledger rows `l` (already limited to what counts). Read with
 * breakdownOf(row). Each part says how many entries and how many points.
 */
const PARTS = {
  welcome: "l.kind = 'welcome'",
  bonus: "l.kind = 'bonus'",
  direct: "l.kind = 'referral' AND COALESCE(l.level, 1) = 1",
  chain: "l.kind = 'referral' AND l.level > 1",
  main: "l.kind = 'network'",
  milestone: "l.kind = 'milestone'",
  seva: "l.kind = 'seva'",
  promotion: "l.kind = 'promotion'",
  adjustment: "l.kind = 'adjustment'",
  redeemed: "l.kind = 'redemption'",
  refund: "l.kind = 'refund'",
};
const BREAKDOWN_COLUMNS = Object.entries(PARTS)
  .map(([key, when]) => `ROUND(COALESCE(SUM(l.points) FILTER (WHERE ${when}), 0), 3)::float8 AS ${key}_points, COUNT(*) FILTER (WHERE ${when})::int AS ${key}_count`)
  .join(", ");

/** { total, parts: { direct: { points, count }, ... } } from a row with BREAKDOWN_COLUMNS (missing row = all zero). */
export function breakdownOf(row) {
  const parts = Object.fromEntries(Object.keys(PARTS).map((key) => [key, { points: row?.[`${key}_points`] ?? 0, count: row?.[`${key}_count`] ?? 0 }]));
  return { total: Object.values(parts).reduce((sum, p) => sum + p.points, 0), parts };
}

/** Adds several breakdowns together (the admin's totals). */
function addBreakdowns(list) {
  const parts = Object.fromEntries(Object.keys(PARTS).map((key) => [key, { points: 0, count: 0 }]));
  for (const b of list) for (const key of Object.keys(PARTS)) {
    parts[key].points += b.parts[key].points;
    parts[key].count += b.parts[key].count;
  }
  return { total: Object.values(parts).reduce((sum, p) => sum + p.points, 0), parts };
}

/* ───────── Crediting ───────── */

/**
 * Pays everyone above each new person in their own line of referrers (level 1 = whoever owns the code, level 2 the person above
 * them ...), as far up as the chain goes: the points of that level, and deeperPoints for every level past the list, so everyone up
 * to the top is paid. The main account is the top of every chain (and the owner for someone who joined without a code). Other
 * branches are never paid. `newUserIds` null = everyone ever, which only fills in what is missing (the admin's "credit earlier
 * referrals"). Returns the rows added.
 */
export async function creditChain(newUserIds, rules) {
  const root = await mainAccountId(rules);
  return sql(
    `WITH RECURSIVE up(new_id, user_id, level) AS (
       SELECT r.referred_user_id, r.referrer_id, 1 FROM referrals r WHERE $1::uuid[] IS NULL OR r.referred_user_id = ANY($1::uuid[])
       UNION ALL
       SELECT up.new_id, r.referrer_id, up.level + 1 FROM up JOIN referrals r ON r.referred_user_id = up.user_id WHERE up.level < ${DEPTH}
     ),
     chain AS (
       SELECT new_id, user_id, level FROM up
       UNION ALL
       -- the top of a chain that does not reach the main account (its first person joined without a code): the main account is next
       SELECT up.new_id, $4::uuid, up.level + 1 FROM up
        WHERE $4::uuid IS NOT NULL AND up.user_id <> $4::uuid
          AND NOT EXISTS (SELECT 1 FROM referrals r WHERE r.referred_user_id = up.user_id)
       UNION ALL
       -- joined without a code: directly under the main account
       SELECT u.id, $4::uuid, 1 FROM users u
        WHERE $4::uuid IS NOT NULL AND u.id <> $4::uuid AND ($1::uuid[] IS NULL OR u.id = ANY($1::uuid[])) AND ${UNREFERRED}
     ),
     pay AS (
       SELECT c.new_id, c.user_id, c.level,
              CASE WHEN c.level <= jsonb_array_length($2::jsonb) THEN ($2::jsonb ->> (c.level - 1))::int ELSE $3::int END AS points
         FROM chain c
         JOIN users u ON u.id = c.user_id AND u.deleted_at IS NULL AND u.is_blocked = FALSE
         JOIN users n ON n.id = c.new_id AND n.deleted_at IS NULL
     )
     INSERT INTO referral_ledger (user_id, kind, level, points, related_user_id, source_user_id, reason, credit_key)
     SELECT p.user_id, 'referral', p.level, p.points, p.new_id, src.referrer_id,
            CASE WHEN src.referrer_id IS NULL THEN 'Joined without a referral code (directly under you)'
                 WHEN p.level = 1 THEN 'Joined with your referral code'
                 ELSE 'Joined your network (level ' || p.level || ')' END,
            'referral:' || p.new_id || ':' || p.level
       FROM pay p LEFT JOIN referrals src ON src.referred_user_id = p.new_id
      WHERE p.points > 0
     ON CONFLICT (credit_key) DO NOTHING
     RETURNING user_id, level, points::float8 AS points, related_user_id`,
    [newUserIds, JSON.stringify(rules.levelPoints), rules.deeperPoints, root],
  );
}

/**
 * Records the milestones people have now reached and pays their points. `userIds` null = everyone with a network (after the
 * admin changes the targets). A milestone, once reached, stays reached.
 */
export async function awardMilestones(userIds, rules) {
  // the main account's network is everyone: those who joined without a code sit directly under it, with all below them
  const main = await mainAccountId(rules);
  const won = await sql(
    `WITH RECURSIVE down(owner, id, depth) AS (
       SELECT r.referrer_id, r.referred_user_id, 1 FROM referrals r WHERE $1::uuid[] IS NULL OR r.referrer_id = ANY($1::uuid[])
       UNION ALL
       SELECT $3::uuid, u.id, 1 FROM users u
        WHERE $3::uuid IS NOT NULL AND ($1::uuid[] IS NULL OR $3::uuid = ANY($1::uuid[])) AND u.id <> $3::uuid AND ${UNREFERRED}
       UNION ALL
       SELECT d.owner, r.referred_user_id, d.depth + 1 FROM down d JOIN referrals r ON r.referrer_id = d.id WHERE d.depth < ${DEPTH}
     ),
     size AS (
       SELECT d.owner AS user_id, COUNT(*) FILTER (WHERE $2::text = 'network' OR d.depth = 1)::int AS n
         FROM down d JOIN users x ON x.id = d.id AND x.deleted_at IS NULL
        GROUP BY d.owner
     ),
     won AS (
       INSERT INTO referral_achievements (user_id, milestone_id, network_size)
       SELECT s.user_id, m.id, s.n
         FROM size s
         JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL AND u.is_blocked = FALSE
         JOIN referral_milestones m ON m.is_active AND m.target <= s.n
       ON CONFLICT (user_id, milestone_id) DO NOTHING
       RETURNING user_id, milestone_id, network_size
     )
     SELECT won.user_id, won.milestone_id, won.network_size, m.name, m.level, m.points, m.benefits, m.tier
       FROM won JOIN referral_milestones m ON m.id = won.milestone_id`,
    [userIds, rules.milestoneBasis, main],
  );
  const paying = won.filter((w) => w.points > 0);
  if (paying.length) {
    await sql(
      `INSERT INTO referral_ledger (user_id, kind, points, milestone_id, reason, credit_key)
       SELECT w.user_id, 'milestone', w.points, w.milestone_id, 'Milestone reached: ' || w.name, 'milestone:' || w.user_id || ':' || w.milestone_id
         FROM jsonb_to_recordset($1::jsonb) AS w(user_id uuid, milestone_id uuid, points int, name text)
       ON CONFLICT (credit_key) DO NOTHING`,
      [JSON.stringify(paying.map(({ user_id, milestone_id, points, name }) => ({ user_id, milestone_id, points, name })))],
    );
  }
  // ranks reached before the admin gave them points: pay those now (once per person and rank, like any rank's points)
  const late = await sql(
    `WITH late AS (
       INSERT INTO referral_ledger (user_id, kind, points, milestone_id, reason, credit_key)
       SELECT a.user_id, 'milestone', m.points, m.id, 'Rank reward: ' || m.name, 'milestone:' || a.user_id || ':' || m.id
         FROM referral_achievements a
         JOIN referral_milestones m ON m.id = a.milestone_id AND m.is_active AND m.points > 0
         JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL AND u.is_blocked = FALSE
        WHERE ($1::uuid[] IS NULL OR a.user_id = ANY($1::uuid[]))
       ON CONFLICT (credit_key) DO NOTHING
       RETURNING user_id, points, milestone_id
     )
     SELECT late.user_id, SUM(late.points)::int AS points, string_agg(m.name, ', ' ORDER BY m.level) AS names
       FROM late JOIN referral_milestones m ON m.id = late.milestone_id
      GROUP BY late.user_id`,
    [userIds],
  );
  for (const l of late) {
    await NotificationModel.notify(l.user_id, {
      kind: "success",
      category: "system",
      title: `You earned ${l.points} points for your rank`,
      message: `A reward for the rank you reached (${l.names}). Your points are in your wallet. Jai Shri Shyam!`,
      link: "/profile#points",
      dedupeKey: `rank-reward:${l.user_id}:${l.names}`,
    }).catch(() => {});
  }
  // one note per person: their highest new step (climbing three at once is one piece of news)
  const best = new Map();
  for (const w of won) if (!best.has(w.user_id) || best.get(w.user_id).level < w.level) best.set(w.user_id, w);
  for (const w of best.values()) {
    await NotificationModel.notify(w.user_id, {
      kind: "success",
      category: "system",
      title: w.tier ? `New rank: ${w.name}` : `Milestone reached: ${w.name}`,
      message: `${w.network_size} people have joined through you.${w.points > 0 ? ` You earned ${w.points} points.` : ""}${w.benefits ? ` ${w.benefits}` : ""} Jai Shri Shyam!`,
      link: "/profile#referrals",
      dedupeKey: `milestone:${w.milestone_id}`,
    }).catch(() => {});
  }
  return won;
}

/**
 * A new account joined with `code`: link it under the code's owner, then pay the new person, the owner and everyone above
 * the owner as the rules say, and record any milestones reached. Safe to call twice. Returns true when it was linked now.
 */
export async function redeem(code, userId) {
  const rules = await readRules();
  const ownerId = await ownerIdOf(code);
  if (!ownerId) return false;
  // whoever owns the code earns the direct referrer's points, the main account included
  const level1 = pointsAt(rules, 1);
  // ROHIT300 while 300 is one of the admin's offers: the new person's referral bonus is 300 instead of the usual
  const offer = offerOf(normaliseCode(code) ?? code, rules);
  const bonus = offer ?? rules.referralBonusPoints;
  const [link] = await sql(
    `INSERT INTO referrals (referrer_id, referred_user_id, code, points, referred_points)
     SELECT o.id, n.id, $1::varchar, $3::int, $4::int FROM users o, users n
      WHERE o.id = $5::uuid AND o.deleted_at IS NULL AND o.is_blocked = FALSE
        AND n.id = $2::uuid AND o.id <> n.id
     ON CONFLICT (referred_user_id) DO NOTHING
     RETURNING referrer_id, (SELECT full_name FROM users WHERE id = $2::uuid) AS name`,
    [code, userId, level1, rules.welcomePoints + bonus, ownerId],
  );
  if (!link) return false;

  let paid = [];
  try {
    await creditWelcome([userId], rules);
    if (bonus > 0) {
      await sql(
        `INSERT INTO referral_ledger (user_id, kind, points, related_user_id, source_user_id, reason, credit_key)
         VALUES ($1::uuid, 'bonus', $2::int, $1::uuid, $3::uuid, $4::text, 'bonus:' || $1::text)
         ON CONFLICT (credit_key) DO NOTHING`,
        [userId, bonus, link.referrer_id, offer ? `Offer bonus for joining with code ${code} (${offer} points)` : "Referral bonus for joining with a referral code"],
      );
    }
    paid = await creditChain([userId], rules);
  } catch (error) {
    // before migration 059 the row in `referrals` is the whole record, as it always was
    if (!isMissingSchema(error)) throw error;
    paid = level1 > 0 ? [{ user_id: link.referrer_id, level: 1, points: level1 }] : [];
  }

  const first = link.name.trim().split(/\s+/)[0];
  for (const row of paid) {
    await NotificationModel.notify(row.user_id, {
      kind: "success",
      category: "system",
      title: `You earned ${row.points} points`,
      message:
        row.level === 1
          ? `${link.name} joined Shyam Jagat Foundation with your referral code. Jai Shri Shyam!`
          : `${first} joined your network (level ${row.level}). Jai Shri Shyam!`,
      link: "/profile#referrals",
      dedupeKey: `referral:${userId}:${row.level}`,
    });
  }
  if (rules.welcomePoints + bonus > 0) {
    await NotificationModel.notify(userId, {
      kind: "success",
      category: "system",
      title: `Welcome! You earned ${rules.welcomePoints + bonus} points`,
      message: `${rules.welcomePoints} welcome points and ${bonus} for joining with ${offer ? `the offer code ${code}` : "a referral code"}. Use them for a discount on seva, or share your own code to earn more. Jai Shri Shyam!`,
      link: "/profile#points",
      dedupeKey: `referral-welcome:${userId}`,
    });
  }

  // everyone above the new person now has a bigger network, and so has the main account at the top of the whole tree
  const upline = await uplineOf(userId).catch(() => []);
  const main = await mainAccountId(rules).catch(() => null);
  const above = [...new Set([...upline.map((u) => u.id), ...(main ? [main] : [])])];
  if (above.length) await awardMilestones(above, rules).catch((error) => {
    if (!isMissingSchema(error)) console.error("[referral] milestones:", error.message);
  });
  return true;
}

/* ───────── Reading ───────── */

/** The people above `userId`, nearest first (for the admin, and for crediting). Never shown to the person. */
export async function uplineOf(userId) {
  return sql(
    `WITH RECURSIVE up(id, level) AS (
       SELECT r.referrer_id, 1 FROM referrals r WHERE r.referred_user_id = $1
       UNION ALL
       SELECT r.referrer_id, up.level + 1 FROM up JOIN referrals r ON r.referred_user_id = up.id WHERE up.level < ${DEPTH}
     )
     SELECT up.id, up.level, u.full_name AS name, u.deleted_at IS NOT NULL AS deleted FROM up JOIN users u ON u.id = up.id ORDER BY up.level`,
    [userId],
  );
}

/** How many people are below `userId` at each depth (index 0 = their own referrals). */
async function levelsOf(userId) {
  const main = await mainAccountId(await readRules());
  const rows = await sql(
    `WITH RECURSIVE down(id, depth) AS (
       SELECT r.referred_user_id, 1 FROM referrals r WHERE r.referrer_id = $1
       UNION ALL
       -- the main account: everyone who joined without a code is its own first row, and all below them follow
       SELECT u.id, 1 FROM users u WHERE $1::uuid = $2::uuid AND u.id <> $1::uuid AND ${UNREFERRED}
       UNION ALL
       SELECT r.referred_user_id, d.depth + 1 FROM down d JOIN referrals r ON r.referrer_id = d.id WHERE d.depth < ${DEPTH}
     )
     SELECT d.depth, COUNT(*)::int AS n FROM down d JOIN users x ON x.id = d.id AND x.deleted_at IS NULL AND x.role <> 'admin' GROUP BY d.depth ORDER BY d.depth`,
    [userId, main],
  );
  const levels = [];
  for (const row of rows) levels[row.depth - 1] = row.n;
  return Array.from(levels, (n) => n ?? 0);
}

async function balanceOf(userId) {
  const [row] = await sql(`SELECT ${BREAKDOWN_COLUMNS} FROM referral_ledger l WHERE l.user_id = $1 AND ${COUNTED}`, [userId]);
  const breakdown = breakdownOf(row);
  const p = breakdown.parts;
  const byKind = {
    welcome: p.welcome.points,
    referral: p.direct.points + p.chain.points,
    network: p.main.points,
    milestone: p.milestone.points,
    seva: p.seva.points,
    adjustment: p.adjustment.points,
    bonus: p.bonus.points,
    promotion: p.promotion.points,
    redeemed: p.redeemed.points,
    refund: p.refund.points,
  };
  return { total: breakdown.total, byKind, breakdown };
}

/** Everyone who joined without a code: they sit directly under the main account. */
// Admin accounts are for the admin panel only: they are never placed in the tree or counted in anyone's network.
// A volunteer-only account (free, nothing paid or registered) is not part of the tree either: it is listed with the volunteers.
const VOLUNTEER_ONLY = `(EXISTS (SELECT 1 FROM volunteers vo WHERE vo.user_id = u.id)
  AND NOT COALESCE(u.is_member, FALSE)
  AND NOT EXISTS (SELECT 1 FROM registration_payments rp WHERE rp.user_id = u.id AND rp.status = 'paid')
  AND NOT EXISTS (SELECT 1 FROM all_registrations ar WHERE ar.user_id = u.id))`;
const UNREFERRED = `u.deleted_at IS NULL AND u.role <> 'admin' AND NOT EXISTS (SELECT 1 FROM referrals p WHERE p.referred_user_id = u.id) AND NOT ${VOLUNTEER_ONLY}`;

async function milestonesFor(userId, size) {
  const rows = await sql(
    `SELECT m.id, m.level, m.name, m.tier, m.division, m.target, m.points, m.benefits, a.achieved_at
       FROM referral_milestones m LEFT JOIN referral_achievements a ON a.milestone_id = m.id AND a.user_id = $1
      WHERE (m.is_active OR a.id IS NOT NULL) AND ${IN_LADDER("m")}
      ORDER BY m.level`,
    [userId],
  );
  return rows.map((m) => ({
    id: m.id,
    level: m.level,
    name: m.name,
    tier: m.tier ?? null,
    division: m.division ?? null,
    target: m.target,
    points: m.points,
    benefits: m.benefits ?? null,
    achievedAt: m.achieved_at ?? null,
    progress: Math.min(1, size / m.target),
  }));
}

/* ───────── Ranks: the milestones that carry a rank (Star … Crown Ambassador) ───────── */

export { RANK_TIERS, LEGACY_RANK_TIERS } from "../config/ranks.js";

/**
 * Which rank rows count, for milestone `m`: once the new ladder exists (ranks with no step), only those; the earlier ladder's
 * steps (Bronze 3 … Arc 1, which carry a step) are retired then, kept only as history. Until then, the earlier ladder counts.
 * Plain milestones (no rank) always count.
 */
const IN_LADDER = (m) =>
  `(${m}.tier IS NULL OR ${m}.division IS NULL OR NOT EXISTS (SELECT 1 FROM referral_milestones nl WHERE nl.tier IS NOT NULL AND nl.division IS NULL))`;

/** What anyone may see of a rank. */
const publicRank = (m) => (m ? { name: m.name, tier: m.tier, division: m.division ?? null } : null);

/**
 * Where someone stands on the ladder, from its steps (lowest first, each with `achievedAt` and `seenAt`): their rank (the
 * highest step reached), the next step, and the news they have not seen yet (the highest new step, how many steps it was
 * and the points they brought). Pure.
 */
export function rankLadder(steps, size) {
  const reached = steps.filter((s) => s.achievedAt);
  const rank = reached.at(-1) ?? null;
  const next = steps.find((s) => !s.achievedAt && s.isActive !== false && s.level > (rank?.level ?? 0)) ?? null;
  const unseen = reached.filter((s) => !s.seenAt);
  const top = unseen.at(-1);
  return {
    rank: rank && { ...publicRank(rank), level: rank.level, target: rank.target, benefits: rank.benefits ?? null, achievedAt: rank.achievedAt },
    next: next && { ...publicRank(next), level: next.level, target: next.target, needed: Math.max(0, next.target - size) },
    news: top
      ? { ...publicRank(top), steps: unseen.length, points: unseen.reduce((sum, s) => sum + (s.points ?? 0), 0), benefits: top.benefits ?? null, achievedAt: top.achievedAt }
      : null,
  };
}

/** A person's rank, the next one, and any rank they have reached but not yet been shown. Awards anything due first. */
export async function myRank(userId) {
  const rules = await readRules();
  await awardMilestones([userId], rules);
  const levels = await levelsOf(userId);
  const size = rules.milestoneBasis === "direct" ? levels[0] ?? 0 : levels.reduce((sum, n) => sum + (n ?? 0), 0);
  const rows = await sql(
    `SELECT m.level, m.name, m.tier, m.division, m.target, m.points, m.benefits, m.is_active, a.achieved_at, a.seen_at
       FROM referral_milestones m LEFT JOIN referral_achievements a ON a.milestone_id = m.id AND a.user_id = $1
      WHERE m.tier IS NOT NULL AND (m.is_active OR a.id IS NOT NULL) AND ${IN_LADDER("m")}
      ORDER BY m.level`,
    [userId],
  );
  const steps = rows.map((m) => ({
    level: m.level,
    name: m.name,
    tier: m.tier,
    division: m.division,
    target: m.target,
    points: m.points,
    benefits: m.benefits,
    isActive: m.is_active,
    achievedAt: m.achieved_at,
    seenAt: m.seen_at,
  }));
  return { size, basis: rules.milestoneBasis, ...rankLadder(steps, size) };
}

/** The person has seen their new rank: no dialog for it again. */
export async function markRankSeen(userId) {
  await sql(`UPDATE referral_achievements SET seen_at = NOW() WHERE user_id = $1 AND seen_at IS NULL`, [userId]);
}

/** Each person's rank (name, metal and step), for cards and lists: { userId: rank }. Nobody without one is in it. */
export async function ranksOf(userIds) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await sql(
    `SELECT DISTINCT ON (a.user_id) a.user_id, m.name, m.tier, m.division
       FROM referral_achievements a JOIN referral_milestones m ON m.id = a.milestone_id
      WHERE a.user_id = ANY($1::uuid[]) AND m.tier IS NOT NULL AND ${IN_LADDER("m")}
      ORDER BY a.user_id, m.level DESC`,
    [ids],
  ).catch((error) => {
    if (isMissingSchema(error)) return [];
    throw error;
  });
  return new Map(rows.map((r) => [r.user_id, publicRank(r)]));
}

/**
 * Everything the person's Refer & Earn shows. Above them, only the person who invited them (never the main account, never
 * anyone higher). People
 * below them appear as short cards (no email or phone).
 */
export async function summaryFor(userId, { forAdmin = false } = {}) {
  const base = await ReferralModel.summaryFor(userId);
  const rules = await readRules();
  let invitedBy = base.invitedBy ? (forAdmin ? base.invitedBy : { joinedAt: base.invitedBy.joinedAt }) : null;
  try {
    const [balance, levels, root] = await Promise.all([balanceOf(userId), levelsOf(userId), mainAccountId(rules)]);
    // a member sees the person who invited them (one step up, no further), but never the main account at the top
    if (base.invitedBy && !forAdmin && base.invitedBy.id !== root) invitedBy = { name: base.invitedBy.name, joinedAt: base.invitedBy.joinedAt };
    const isMain = root === userId;
    const network = levels.reduce((sum, n) => sum + (n ?? 0), 0);
    const size = rules.milestoneBasis === "direct" ? levels[0] ?? 0 : network;
    // each direct referral's own network, for the cards
    const teams = await sql(
      `WITH RECURSIVE down(root, id, depth) AS (
         SELECT r.referred_user_id, c.referred_user_id, 1 FROM referrals r JOIN referrals c ON c.referrer_id = r.referred_user_id WHERE r.referrer_id = $1
         UNION ALL
         SELECT d.root, c.referred_user_id, d.depth + 1 FROM down d JOIN referrals c ON c.referrer_id = d.id WHERE d.depth < ${DEPTH}
       )
       SELECT d.root, COUNT(*)::int AS n FROM down d JOIN users x ON x.id = d.id AND x.deleted_at IS NULL GROUP BY d.root`,
      [userId],
    );
    const teamOf = Object.fromEntries(teams.map((t) => [t.root, t.n]));
    return {
      ...base,
      invitedBy,
      ledger: true,
      rules,
      points: balance.total,
      referralPoints: balance.byKind.referral ?? 0,
      welcomeEarned: balance.byKind.welcome ?? 0,
      milestonePoints: balance.byKind.milestone ?? 0,
      adjustments: balance.byKind.adjustment ?? 0,
      networkPoints: balance.byKind.network ?? 0,
      sevaPoints: balance.byKind.seva ?? 0,
      breakdown: balance.breakdown,
      isMain,
      // the offer their code carries now (ROHIT300 -> 300), shown on their code card
      codeOffer: offerOf(base.code, rules),
      secondCode: (await codesOf(userId)).secondCode ?? null,
      offersPaused: OFFERS_PAUSED,
      pointsPerReferral: pointsAt(rules, 1),
      welcomePoints: rules.joinerPoints,
      network,
      levels,
      people: base.people.map((p) => ({ ...p, team: teamOf[p.id] ?? 0 })),
      milestones: await milestonesFor(userId, size),
    };
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    return { ...base, invitedBy, ledger: false, rules, network: base.count, levels: base.count ? [base.count] : [], milestones: [] };
  }
}

/**
 * The people `parentId` referred, for opening the tree one branch at a time. A member may open only their own branch:
 * `rootId` is whose tree it is (null for the admin, who may open any).
 */
export async function branch(parentId, rootId = null) {
  // under the main account: also everyone who joined without a code
  const main = await mainAccountId(await readRules());
  if (rootId && parentId !== rootId && rootId === main) {
    // the main account is at the top of the whole tree: every active member is somewhere below it, including those who
    // joined without a code (who have no "invited by" link to walk up)
    const [member] = await sql(`SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL AND role <> 'admin'`, [parentId]);
    if (!member) throw ApiError.notFound("Not found.");
  } else if (rootId && parentId !== rootId) {
    const [inside] = await sql(
      `WITH RECURSIVE up(id, level) AS (
         SELECT r.referrer_id, 1 FROM referrals r WHERE r.referred_user_id = $2
         UNION ALL
         SELECT r.referrer_id, up.level + 1 FROM up JOIN referrals r ON r.referred_user_id = up.id WHERE up.level < ${DEPTH}
       )
       SELECT level FROM up WHERE id = $1 LIMIT 1`,
      [rootId, parentId],
    );
    // not in their tree: answered as if it did not exist
    if (!inside) throw ApiError.notFound("Not found.");
  }
  const rows = await sql(
    `WITH RECURSIVE kids AS (
       SELECT r.referred_user_id AS id, r.created_at, TRUE AS via_code FROM referrals r JOIN users u ON u.id = r.referred_user_id AND u.deleted_at IS NULL AND u.role <> 'admin'
        WHERE r.referrer_id = $1
       UNION ALL
       SELECT u.id, u.created_at, FALSE FROM users u WHERE $1::uuid = $2::uuid AND u.id <> $1::uuid AND ${UNREFERRED}
     ),
     down(root, id, depth) AS (
       SELECT k.id, r.referred_user_id, 1 FROM kids k JOIN referrals r ON r.referrer_id = k.id
       UNION ALL
       SELECT d.root, r.referred_user_id, d.depth + 1 FROM down d JOIN referrals r ON r.referrer_id = d.id WHERE d.depth < ${DEPTH}
     )
     SELECT u.id, u.full_name, u.avatar_url, u.location, u.is_verified, u.role, k.created_at AS joined_at, k.via_code,
            (SELECT COUNT(*) FROM down d JOIN users x ON x.id = d.id AND x.deleted_at IS NULL WHERE d.root = u.id AND d.depth = 1)::int AS direct,
            (SELECT COUNT(*) FROM down d JOIN users x ON x.id = d.id AND x.deleted_at IS NULL WHERE d.root = u.id)::int AS network,
            ROUND((SELECT COALESCE(SUM(l.points), 0) FROM referral_ledger l WHERE l.user_id = u.id AND ${COUNTED}), 3)::float8 AS points,
            -- a few of the people they invited, for the faces on their card (real photos first)
            (SELECT COALESCE(json_agg(f), '[]'::json) FROM (
               SELECT x.id, x.full_name AS name, x.avatar_url AS "photoUrl" FROM referrals r2 JOIN users x ON x.id = r2.referred_user_id AND x.deleted_at IS NULL AND x.role <> 'admin'
                WHERE r2.referrer_id = u.id ORDER BY (x.avatar_url IS NULL), r2.created_at LIMIT 5) f) AS faces
       FROM kids k JOIN users u ON u.id = k.id
      ORDER BY k.via_code DESC, network DESC, k.created_at
      LIMIT 500`,
    [parentId, main],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.full_name,
    photoUrl: r.avatar_url ?? null,
    location: r.location ?? null,
    verified: Boolean(r.is_verified),
    joinedAt: r.joined_at,
    direct: r.direct,
    network: r.network,
    points: r.points,
    viaCode: r.via_code,
    role: r.role,
    faces: Array.isArray(r.faces) ? r.faces : [],
  }));
}

/**
 * A person's ledger, newest first. A member sees who joined (their own network) but not who referred them; the admin sees all.
 * `ownOnly` leaves out what came from other people's referrals (level 2 and deeper, the main account's reward) and entries that
 * were reversed. It only changes the list: balances still count every credited entry.
 */
export async function ledgerOf(userId, { before = null, limit = 50, forAdmin = false, ownOnly = false } = {}) {
  const rows = await sql(
    `SELECT l.*, r.full_name AS related_name, s.full_name AS source_name, a.full_name AS admin_name, m.name AS milestone_name,
            (r.deleted_at IS NOT NULL) AS related_left
       FROM referral_ledger l
       LEFT JOIN users r ON r.id = l.related_user_id
       LEFT JOIN users s ON s.id = l.source_user_id
       LEFT JOIN users a ON a.id = l.admin_id
       LEFT JOIN referral_milestones m ON m.id = l.milestone_id
      WHERE l.user_id = $1 AND ($2::timestamptz IS NULL OR l.created_at < $2::timestamptz)
        ${ownOnly ? "AND l.status <> 'reversed' AND l.kind <> 'network' AND NOT (l.kind = 'referral' AND COALESCE(l.level, 1) > 1)" : ""}
      ORDER BY l.created_at DESC
      LIMIT $3`,
    [userId, before, Math.min(Math.max(limit, 1), 200)],
  );
  return rows.map((l) => {
    const counts = l.status === "credited" && !(l.kind === "referral" && l.related_left);
    const item = {
      id: l.id,
      kind: l.kind,
      level: l.level ?? null,
      points: Number(l.points),
      reason: l.reason,
      status: l.status,
      counts,
      createdAt: l.created_at,
      // a member's own network only: a welcome row's "related" is themselves
      relatedName: l.kind === "referral" || l.kind === "network" ? l.related_name : null,
      milestone: l.milestone_name ?? null,
      // a spend or a refund of points: which payment, and what the points were worth on it
      orderService: l.order_service ?? null,
      orderId: l.order_id ?? null,
      discountRupees: l.discount_rupees == null ? null : Number(l.discount_rupees),
      expiresAt: l.expires_at ?? null,
    };
    if (!forAdmin) return item;
    return {
      ...item,
      relatedUserId: l.related_user_id,
      relatedName: l.related_name,
      sourceUserId: l.source_user_id,
      sourceName: l.source_name,
      adminName: l.admin_name,
      reversedAt: l.reversed_at,
      reversedReason: l.reversed_reason,
      creditKey: l.credit_key,
    };
  });
}

/* ───────── The admin ───────── */

/** Everyone's balance, own referrals and whole network, and the latest ledger rows. */
export async function overview() {
  const rules = await readRules();
  try {
    const main = await mainAccountId(rules);
    const people = await sql(
      `WITH RECURSIVE down(owner, id, depth) AS (
         SELECT r.referrer_id, r.referred_user_id, 1 FROM referrals r
         UNION ALL
         SELECT d.owner, r.referred_user_id, d.depth + 1 FROM down d JOIN referrals r ON r.referrer_id = d.id WHERE d.depth < ${DEPTH}
       ),
       size AS (
         SELECT d.owner, COUNT(*) FILTER (WHERE d.depth = 1)::int AS direct, COUNT(*)::int AS network
           FROM down d JOIN users x ON x.id = d.id AND x.deleted_at IS NULL GROUP BY d.owner
       ),
       bal AS (SELECT l.user_id, ROUND(SUM(l.points), 3)::float8 AS points, ${BREAKDOWN_COLUMNS} FROM referral_ledger l WHERE ${COUNTED} GROUP BY l.user_id),
       won AS (SELECT a.user_id, MAX(m.level) AS level FROM referral_achievements a JOIN referral_milestones m ON m.id = a.milestone_id GROUP BY a.user_id)
       SELECT u.id, u.full_name, u.email, u.mobile, u.avatar_url, u.referral_code, to_jsonb(bal) AS bal,
              COALESCE(bal.points, 0) AS points, COALESCE(size.direct, 0) AS direct, COALESCE(size.network, 0) AS network, won.level AS milestone,
              o.id AS invited_by_id, o.full_name AS invited_by_name
         FROM users u
         LEFT JOIN size ON size.owner = u.id
         LEFT JOIN bal ON bal.user_id = u.id
         LEFT JOIN won ON won.user_id = u.id
         LEFT JOIN referrals mine ON mine.referred_user_id = u.id
         LEFT JOIN users o ON o.id = mine.referrer_id AND o.deleted_at IS NULL
        WHERE u.deleted_at IS NULL
        ORDER BY points DESC, network DESC, u.created_at DESC`,
    );
    const recent = await sql(
      `SELECT l.id, l.kind, l.level, l.points::float8 AS points, l.reason, l.status, l.created_at, u.id AS user_id, u.full_name AS user_name,
              r.full_name AS related_name, a.full_name AS admin_name
         FROM referral_ledger l JOIN users u ON u.id = l.user_id LEFT JOIN users r ON r.id = l.related_user_id LEFT JOIN users a ON a.id = l.admin_id
        ORDER BY l.created_at DESC LIMIT 100`,
    );
    const ranks = await ranksOf(people.map((row) => row.id));
    const list = people.map((row) => ({
      userId: row.id,
      name: row.full_name,
      email: row.email,
      mobile: row.mobile,
      avatarUrl: row.avatar_url ?? null,
      code: row.referral_code,
      points: row.points,
      count: row.direct,
      network: row.network,
      milestone: row.milestone ?? null,
      // their rank (Bronze 3 … Arc 1), when they have one
      rank: ranks.get(row.id) ?? null,
      invitedBy: row.invited_by_id ? { id: row.invited_by_id, name: row.invited_by_name } : null,
      breakdown: breakdownOf(row.bal),
      isMain: row.id === main,
    }));
    return {
      ledger: true,
      rules,
      mainAccount: main ? { id: main, name: list.find((p) => p.userId === main)?.name ?? null } : null,
      breakdown: addBreakdowns(list.map((p) => p.breakdown)),
      pointsPerReferral: pointsAt(rules, 1),
      welcomePoints: rules.joinerPoints,
      totals: {
        referrals: list.reduce((sum, p) => sum + p.count, 0),
        points: list.reduce((sum, p) => sum + p.points, 0),
        referrers: list.filter((p) => p.count > 0).length,
      },
      people: list,
      recent: recent.map((row) => ({
        id: row.id,
        kind: row.kind,
        level: row.level ?? null,
        points: row.points,
        reason: row.reason,
        status: row.status,
        createdAt: row.created_at,
        user: { id: row.user_id, name: row.user_name },
        relatedName: row.related_name ?? null,
        adminName: row.admin_name ?? null,
      })),
    };
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    return { ...(await ReferralModel.overview()), ledger: false, rules };
  }
}

/** One person, as the admin sees them: their summary, who is above them, and their own ledger entries. */
export async function adminDetail(userId) {
  const [user] = await sql(`SELECT full_name FROM users WHERE id = $1`, [userId]);
  if (!user) throw ApiError.notFound("This account was not found.");
  const summary = await summaryFor(userId, { forAdmin: true });
  const upline = await uplineOf(userId);
  const ledger = summary.ledger ? await ledgerOf(userId, { limit: 200, forAdmin: true, ownOnly: true }) : [];
  return { ...summary, name: user.full_name, upline: upline.map((u) => ({ id: u.id, level: u.level, name: u.name, left: u.deleted })), entries: ledger };
}

/**
 * The top of the whole tree: the main account, with everyone below it (everyone who joined without a code is directly under
 * it). Before there is any admin, the people who referred someone and were referred by no one, as before.
 */
export async function roots() {
  const main = await mainAccountId(await readRules());
  if (main) {
    const [row] = await sql(
      `SELECT u.id, u.full_name, u.avatar_url, u.location, u.is_verified, u.role, u.created_at,
              ((SELECT COUNT(*) FROM referrals r JOIN users x ON x.id = r.referred_user_id AND x.deleted_at IS NULL WHERE r.referrer_id = u.id)
                + (SELECT COUNT(*) FROM users v WHERE v.id <> u.id AND v.deleted_at IS NULL AND v.role <> 'admin' AND NOT EXISTS (SELECT 1 FROM referrals p WHERE p.referred_user_id = v.id)))::int AS direct,
              (SELECT COUNT(*) FROM users v WHERE v.id <> u.id AND v.deleted_at IS NULL AND v.role <> 'admin')::int AS network,
              ROUND((SELECT COALESCE(SUM(l.points), 0) FROM referral_ledger l WHERE l.user_id = u.id AND ${COUNTED}), 3)::float8 AS points
         FROM users u WHERE u.id = $1`,
      [main],
    );
    return [
      {
        id: row.id,
        name: row.full_name,
        photoUrl: row.avatar_url ?? null,
        location: row.location ?? null,
        verified: Boolean(row.is_verified),
        joinedAt: row.created_at,
        direct: row.direct,
        network: row.network,
        points: row.points,
        viaCode: false,
        role: row.role,
        isMain: true,
      },
    ];
  }
  const rows = await sql(
    `SELECT DISTINCT u.id FROM referrals r JOIN users u ON u.id = r.referrer_id AND u.deleted_at IS NULL
      WHERE NOT EXISTS (SELECT 1 FROM referrals p WHERE p.referred_user_id = r.referrer_id)`,
  );
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const all = await sql(
    `WITH RECURSIVE down(root, id, depth) AS (
       SELECT r.referrer_id, r.referred_user_id, 1 FROM referrals r WHERE r.referrer_id = ANY($1::uuid[])
       UNION ALL
       SELECT d.root, r.referred_user_id, d.depth + 1 FROM down d JOIN referrals r ON r.referrer_id = d.id WHERE d.depth < ${DEPTH}
     )
     SELECT u.id, u.full_name, u.avatar_url, u.location, u.is_verified, u.created_at,
            COUNT(*) FILTER (WHERE d.depth = 1)::int AS direct, COUNT(*)::int AS network
       FROM down d JOIN users x ON x.id = d.id AND x.deleted_at IS NULL JOIN users u ON u.id = d.root
      GROUP BY u.id ORDER BY network DESC`,
    [ids],
  );
  return all.map((r) => ({
    id: r.id,
    name: r.full_name,
    photoUrl: r.avatar_url ?? null,
    location: r.location ?? null,
    verified: Boolean(r.is_verified),
    joinedAt: r.created_at,
    direct: r.direct,
    network: r.network,
  }));
}

/** Adds or takes away points by hand. Always with a reason; always on the record. */
export async function adjust(userId, points, reason, adminId, kind = "adjustment") {
  const [user] = await sql(`SELECT id, full_name FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
  if (!user) throw ApiError.notFound("This account was not found.");
  const promotion = kind === "promotion";
  const [row] = await sql(
    `INSERT INTO referral_ledger (user_id, kind, points, reason, credit_key, admin_id)
     VALUES ($1, $5, $2, $3, $6 || gen_random_uuid(), $4) RETURNING *`,
    [userId, points, reason, adminId, promotion ? "promotion" : "adjustment", promotion ? "promo:" : "adjust:"],
  );
  await audit(adminId, promotion ? "points.promotion" : "referral.adjust", userId, { points, reason, entry: row.id });
  await NotificationModel.notify(userId, {
    kind: points > 0 ? "success" : "info",
    category: "system",
    title: points > 0 ? `You received ${points} points` : `${Math.abs(points)} points were taken off`,
    message: reason,
    link: "/profile#referrals",
    dedupeKey: `referral-adjust:${row.id}`,
  }).catch(() => {});
  return row;
}

/** Takes a ledger row back out of the balance (kept, marked reversed). */
export async function reverse(entryId, reason, adminId) {
  const [row] = await sql(
    `UPDATE referral_ledger SET status = 'reversed', reversed_by = $2, reversed_at = NOW(), reversed_reason = $3
      WHERE id = $1 AND status = 'credited' AND kind NOT IN ('redemption', 'refund') RETURNING *`,
    [entryId, adminId, reason],
  );
  if (!row) throw ApiError.notFound("This entry was not found, is already reversed, or is a spend or refund of points (those follow their payment).");
  await audit(adminId, "referral.reverse", row.user_id, { entry: row.id, points: row.points, reason });
  return row;
}

/* ───────── Milestones ───────── */

/** Every milestone, for the admin. `retired`: a step of the earlier ladder, now that the new ranks are in place (history only). */
export async function listMilestones() {
  return sql(
    `SELECT m.*, (SELECT COUNT(*)::int FROM referral_achievements a WHERE a.milestone_id = m.id) AS achieved,
            NOT ${IN_LADDER("m")} AS retired
       FROM referral_milestones m ORDER BY m.level`,
  );
}

/**
 * Saves the whole list. A milestone someone has reached is never deleted (it is switched off instead); new targets are
 * checked against everyone's network at once.
 */
export async function saveMilestones(items, adminId) {
  const current = await listMilestones();
  const keep = new Set(items.filter((i) => i.id).map((i) => i.id));
  const removed = current.filter((m) => !keep.has(m.id));
  // all or nothing: one transaction
  await sql.transaction([
    ...removed.map((gone) =>
      gone.achieved > 0
        ? sql(`UPDATE referral_milestones SET is_active = FALSE WHERE id = $1`, [gone.id])
        : sql(`DELETE FROM referral_milestones WHERE id = $1`, [gone.id]),
    ),
    // levels may swap places: park every remaining one out of the way first
    sql(`UPDATE referral_milestones SET level = level + 1000000`),
    ...items.map((item) => {
      const values = [item.level, item.name, item.target, item.points, item.benefits || null, item.isActive, item.tier ?? null, item.tier ? (item.division ?? null) : null];
      return item.id
        ? sql(`UPDATE referral_milestones SET level = $1, name = $2, target = $3, points = $4, benefits = $5, is_active = $6, tier = $7, division = $8 WHERE id = $9`, [...values, item.id])
        : sql(`INSERT INTO referral_milestones (level, name, target, points, benefits, is_active, tier, division) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, values);
    }),
    // a reached milestone taken off the list stays, switched off, after the others
    sql(`UPDATE referral_milestones SET level = level - 1000000 + 10000 WHERE level > 1000000`),
  ]);
  await audit(adminId, "referral.milestones", null, { count: items.length });
  const awarded = await awardMilestones(null, await readRules());
  return { milestones: await listMilestones(), awarded: awarded.length };
}

/** Fills in anything earlier referrals have not paid under today's rules (upline levels, milestones). Pays nothing twice. */
export async function recalculate(adminId) {
  const rules = await readRules();
  const credited = await creditChain(null, rules);
  const welcomed = await creditWelcome(null, rules);
  const main = [];
  const awarded = await awardMilestones(null, rules);
  for (const row of credited) {
    await NotificationModel.notify(row.user_id, {
      kind: "success",
      category: "system",
      title: `You earned ${row.points} points`,
      message: row.level === 1 ? "For someone who joined with your referral code." : `For someone who joined your network (level ${row.level}).`,
      link: "/profile#referrals",
      dedupeKey: `referral:${row.related_user_id}:${row.level}`,
    }).catch(() => {});
  }
  const all = [...credited, ...welcomed, ...main];
  const points = all.reduce((sum, r) => sum + r.points, 0);
  await audit(adminId, "referral.recalculate", null, { credited: all.length, points, milestones: awarded.length, mainAccount: main.length, welcomed: welcomed.length });
  return { credited: all.length, points, milestones: awarded.length, mainAccount: main.length, welcomed: welcomed.length };
}

/* ───────── Choosing one's own code ───────── */

/**
 * Codes nobody may choose: they could be mistaken for the organisation or for a test, or are a page of the website (a code is
 * also a short link, shyamjagat.com/<code>).
 */
const RESERVED =
  /^(ADMIN|ADMINISTRATOR|SHYAMJAGAT|SHYAM|SHRISHYAM|SJADMIN|SUPPORT|HELP|OFFICIAL|TEST|NULL|UNDEFINED|REFERRAL|REFER|AARTI|ABOUT|ARTISTS|BLOG|CARD|CERTIFICATE|CERTIFICATES|CONTACT|DHARAMSHALA|DONATION|EVENTS|INITIATIVES|LOGIN|MANDIR|NOTIFICATIONS|ORGANISATIONS|PRIVACY|PROFILE|REGISTER|SERVICES|SEVA|SIGNUP|TEAM|TERMS)$/;
/** Each person may hold two codes of their own at once: slot 1 (the main one) and slot 2. */
export const CODE_SLOTS = [1, 2];

/** The person's codes now: { code, secondCode } (secondCode null before migration 072 or when not chosen). */
async function codesOf(userId) {
  try {
    const [row] = await sql(`SELECT referral_code, referral_code_2 FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
    return row ? { code: row.referral_code, secondCode: row.referral_code_2 ?? null, found: true } : { found: false };
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
    const [row] = await sql(`SELECT referral_code FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
    return row ? { code: row.referral_code, secondCode: null, found: true, noSecond: true } : { found: false };
  }
}

/**
 * Whether `userId` may take `wanted` as a code. Returns { code, available, message }. Any 4 to 20 letters and numbers will
 * do (a name, a mobile number). Their own old codes may be taken back; anyone else's code, today's or old, may not.
 */
export async function checkCode(userId, wanted) {
  const code = String(wanted ?? "").toUpperCase().replace(/[\s-]+/g, "");
  const no = (message) => ({ code, available: false, message });
  if (!/^[A-Z0-9]{4,20}$/.test(code)) return no("Use 4 to 20 letters or numbers (no spaces or symbols).");
  if (RESERVED.test(code)) return no("This code is kept for Shyam Jagat Foundation. Please choose another.");
  if (normaliseCode(code) !== code) return no("Use 4 to 20 letters or numbers.");
  const mine = await codesOf(userId);
  if (mine.code === code || mine.secondCode === code) return no("This is already one of your codes.");
  const owner = await ownerIdOf(code);
  if (owner && owner !== userId) return no("Someone already has this code. Please try another.");
  return { code, available: true, offer: null, message: "This code is free." };
}

/**
 * Sets one of a person's two codes (`slot` 1 = the main code, 2 = the second). The code it replaces keeps working for them.
 * No limit on how often. `adminId` set = done by the admin.
 */
export async function changeCode(userId, wanted, { adminId = null, slot = 1 } = {}) {
  const check = await checkCode(userId, wanted);
  if (!check.available) throw ApiError.badRequest(check.message, [{ field: "code", message: check.message }]);
  const me = await codesOf(userId);
  if (!me.found) throw ApiError.notFound("This account was not found.");
  if (slot === 2 && me.noSecond) throw ApiError.serviceUnavailable("The database needs its update first: run `npm run migrate` on the backend.");
  const column = slot === 2 ? "referral_code_2" : "referral_code";
  const before = slot === 2 ? me.secondCode : me.code;
  try {
    await sql.transaction([
      // the code it replaces stays theirs: links and QR codes already shared still work
      ...(before ? [sql(`INSERT INTO referral_code_aliases (code, user_id) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING`, [before, userId])] : []),
      // taking one of their own old codes back
      sql(`DELETE FROM referral_code_aliases WHERE code = $1 AND user_id = $2`, [check.code, userId]),
      sql(`UPDATE users SET ${column} = $1 WHERE id = $2`, [check.code, userId]),
    ]);
  } catch (error) {
    if (error?.code === "23505") throw ApiError.conflict("Someone just took this code. Please try another.", [{ field: "code", message: "Taken." }]);
    if (isMissingSchema(error)) throw ApiError.serviceUnavailable("The database needs its update first: run `npm run migrate` on the backend.");
    throw error;
  }
  const old = { referral_code: before };
  await audit(adminId ?? userId, "referral.code", userId, { slot, from: old.referral_code, to: check.code, byAdmin: Boolean(adminId) });
  return { code: check.code, slot, previous: old.referral_code };
}
