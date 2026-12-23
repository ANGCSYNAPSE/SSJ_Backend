import { sql } from "../config/database.js";
import { listBodies, pathOf } from "./teams.service.js";
import { isVolunteerOnly } from "./access.service.js";
import { ranksOf } from "./referrals.service.js";
import { standingOf } from "./standing.service.js";

/**
 * Where people live, placed in the National Team's tree (country → state → district → town, as far as the tree goes), from
 * their profile: the "City, State" they gave and their address. "Court Road, Purola, Uttarkashi" with the state Uttarakhand
 * puts someone in Uttarkashi district (and in Purola, once Purola is added under it as a town). Used to count how many people
 * each place has, everyone below it included, and to show a person their own place.
 */

/** "Court Road, Purola-Uttarkashi" -> " court road purola uttarkashi " (spaces at both ends, for whole-word matching). */
export const wordsOf = (text) =>
  ` ${String(text ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `;

const STATE = /state|union territory/i;

/** The National Team's tree, ready for matching: its root, its states, and every place under each state. Pure. */
export function placeIndex(bodies) {
  const root = bodies.find((b) => b.team === "national" && !b.parentId);
  if (!root) return null;
  const kids = new Map();
  for (const b of bodies) if (b.parentId) kids.set(b.parentId, [...(kids.get(b.parentId) ?? []), b]);
  // states may sit straight under the country or under a grouping ("States", "Union Territories")
  const near = (kids.get(root.id) ?? []).flatMap((c) => [c, ...(kids.get(c.id) ?? [])]);
  const states = near.filter((b) => STATE.test(b.type ?? ""));
  const below = (id, depth = 1) => (kids.get(id) ?? []).flatMap((c) => [{ body: c, depth, words: wordsOf(c.name) }, ...below(c.id, depth + 1)]);
  return {
    root,
    bodies,
    states: (states.length ? states : near).map((s) => ({ body: s, words: wordsOf(s.name), places: below(s.id) })),
  };
}

/** The deepest place whose name is in `text` (whole words), or null. */
const deepestIn = (places, text) =>
  places.filter((p) => p.words.trim() && text.includes(p.words)).sort((a, b) => b.depth - a.depth || b.words.length - a.words.length)[0] ?? null;

/**
 * The place a person belongs to: the deepest body in the tree their profile names, or null. The state comes from "City, State"
 * (or, failing that, from the address). Below it, the address is looked at first (it says the most: "Purola, Uttarkashi"), then
 * the city. With no state at all, a district named in the address counts when only one state has it. Pure.
 */
export function placeOf({ location, address }, index) {
  if (!index) return null;
  const parts = String(location ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const stateText = wordsOf(parts.length > 1 ? parts[parts.length - 1] : parts[0] ?? "");
  const cityText = wordsOf(parts.length > 1 ? parts.slice(0, -1).join(" ") : "");
  const addressText = wordsOf(address);
  const everything = wordsOf(`${location ?? ""} ${address ?? ""}`);

  const state =
    index.states.find((s) => s.words === stateText) ??
    index.states.find((s) => s.words.trim() && stateText.includes(s.words)) ??
    index.states.find((s) => s.words.trim() && everything.includes(s.words));
  if (state) return (deepestIn(state.places, addressText) ?? deepestIn(state.places, cityText) ?? deepestIn(state.places, stateText))?.body ?? state.body;

  // no state given: a place named in the address or city, if it is in only one state
  const found = index.states.map((s) => deepestIn(s.places, everything)).filter(Boolean);
  return found.length === 1 ? found[0].body : null;
}

/** How many people each place has, everyone below it included: { [bodyId]: n }. Pure. */
export function countPlaces(people, index) {
  const counts = {};
  if (!index) return counts;
  for (const person of people) {
    const place = placeOf(person, index);
    if (!place) continue;
    for (const b of pathOf(index.bodies, place.id)) counts[b.id] = (counts[b.id] ?? 0) + 1;
  }
  return counts;
}

/* the counts change slowly and every visitor asks for them: worked out at most every five minutes */
const TTL = 5 * 60 * 1000;
/** How many faces each place's card shows. */
const FACES = 5;
let cached = null;

async function loadIndex() {
  return placeIndex(await listBodies());
}

/**
 * Everyone's places, worked out together: the counts, and for each place the people in it and below it. Accounts that are
 * deleted, blocked, the team's own (admins) and volunteer-only accounts (listed apart, as Our Volunteers) are left out. The main account is listed like anyone else (as a devotee):
 * only its place at the top of the referral tree is kept from members, not the person.
 */
/**
 * A volunteer-only account (free, nothing paid or registered; see access.service isVolunteerOnly) is not part of the team tree:
 * it is listed under "Our Volunteers" on the team page instead. Someone who holds a post is kept whatever else is true.
 */
const VOLUNTEER_ONLY = `(EXISTS (SELECT 1 FROM volunteers vo WHERE vo.user_id = u.id)
  AND NOT COALESCE(u.is_member, FALSE)
  AND NOT EXISTS (SELECT 1 FROM registration_payments rp WHERE rp.user_id = u.id AND rp.status = 'paid')
  AND NOT EXISTS (SELECT 1 FROM all_registrations ar WHERE ar.user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM donations dn WHERE dn.status = 'paid' AND (dn.user_id = u.id OR (dn.user_id IS NULL AND lower(dn.email) = lower(u.email))))
  AND NOT EXISTS (SELECT 1 FROM team_appointments ta WHERE ta.user_id = u.id AND ta.status = 'approved'))`;

async function placed() {
  if (cached && cached.until > Date.now()) return cached.value;
  const [index, people, posts] = await Promise.all([
    loadIndex(),
    // people with a photo first, so the faces shown on each place are real faces where there are any
    sql(
      `SELECT id, full_name, avatar_url, location, to_jsonb(u) ->> 'address' AS address FROM users u
        WHERE u.deleted_at IS NULL AND u.is_blocked = FALSE AND u.role <> 'admin' AND NOT ${VOLUNTEER_ONLY}
        ORDER BY (u.avatar_url IS NULL), u.is_member DESC, u.created_at`,
    ),
    // the places where people hold a post now (a President of Shimla counts in Shimla even if their address says elsewhere)
    sql(
      `SELECT a.user_id, a.body_id, d.name AS designation FROM team_appointments a
         JOIN users u ON u.id = a.user_id AND u.deleted_at IS NULL AND u.is_blocked = FALSE AND u.role <> 'admin'
         LEFT JOIN designations d ON d.id = a.designation_id
        WHERE a.status = 'approved' AND (a.valid_until IS NULL OR a.valid_until > NOW())`,
    ),
  ]);
  const postsOf = new Map();
  const titlesOf = new Map();
  for (const r of posts) {
    postsOf.set(r.user_id, [...(postsOf.get(r.user_id) ?? []), r.body_id]);
    titlesOf.set(r.user_id, [...(titlesOf.get(r.user_id) ?? []), r]);
  }
  const counts = {};
  const faces = {};
  const peopleIn = new Map();
  let total = 0;
  for (const person of people) {
    const place = index && placeOf(person, index);
    const held = postsOf.get(person.id) ?? [];
    // everyone counts as a member of their place and every place above it, post holders included, each place once per person
    const within = new Set();
    if (index) for (const id of [...(place ? [place.id] : []), ...held]) for (const b of pathOf(index.bodies, id)) within.add(b.id);
    // and everyone is a member of the National Team (the country), even when their address names no place in it yet
    if (index) within.add(index.root.id);
    for (const id of within) counts[id] = (counts[id] ?? 0) + 1;
    total += 1;
    if (!place) continue;
    // someone who holds a post in their own place (or above or below it) is listed with that team ("Team members"), not among
    // the people who live here; someone whose posts are all somewhere else (moved to serve in another place) stays listed at
    // home, marked with where they serve now
    const home = pathOf(index.bodies, place.id).map((b) => b.id);
    const atHome = held.some((id) => home.includes(id) || pathOf(index.bodies, id).some((b) => b.id === place.id));
    if (atHome) continue;
    const movedTo = held.length
      ? (titlesOf.get(person.id) ?? [])
          .map((r) => [r.designation, pathOf(index.bodies, r.body_id).slice(1).map((b) => b.name).join(" / ")].filter(Boolean).join(" · "))
          .join("; ") || null
      : null;
    for (const b of pathOf(index.bodies, place.id)) {
      // a few faces for each place's card: name and photo only (and where they serve, if that is elsewhere)
      if ((faces[b.id] ??= []).length < FACES) faces[b.id].push({ id: person.id, name: person.full_name, photoUrl: person.avatar_url ?? null, movedTo });
      peopleIn.set(b.id, [...(peopleIn.get(b.id) ?? []), { id: person.id, placeId: place.id, movedTo }]);
    }
  }
  const value = { counts, faces, total, peopleIn, index };
  cached = { value, until: Date.now() + TTL };
  return value;
}

/**
 * What a person's card says they are: a Volunteer if they registered as one, else a Devotee (everyone is one, so the site shows
 * no badge for it). Their art and the like follow as tags (their posts are shown on their own).
 */
const standingFields = (s, isVolunteer) => ({
  kind: isVolunteer ? "Volunteer" : "Devotee",
  tags: (s?.tags ?? []).filter((t) => t.kind !== "post" && t.kind !== "volunteer").map((t) => t.label),
});

/** How many people each place has, everyone below it included, and a few of their faces (name and photo only). */
export async function placeCounts() {
  const { counts, faces, total } = await placed();
  return { counts, faces, total };
}

/**
 * The people in a place and below it, for its page: a short card each (name, photo, town or city, where in the tree, member or
 * volunteer, since when, the line they wrote about themselves, their links, their referral code and shared card). Never an
 * address or email; the phone number only to a signed-in viewer (`withPhone`) and only of those who chose to show it.
 */
export async function peopleIn(bodyId, { q = "", limit = 60, offset = 0, withPhone = false } = {}) {
  const { peopleIn: byPlace, index } = await placed();
  const here = byPlace.get(bodyId) ?? [];
  if (!here.length) return [];
  const placeOfId = new Map(here.map((p) => [p.id, p.placeId]));
  const movedOf = new Map(here.map((p) => [p.id, p.movedTo ?? null]));
  const rows = await sql(
    `SELECT u.id, u.full_name, u.avatar_url, u.location, u.mobile, u.is_member, u.is_verified, u.created_at, to_jsonb(u) ->> 'bio' AS bio,
            to_jsonb(u) -> 'social_links' AS social_links, to_jsonb(u) ->> 'referral_code' AS referral_code,
            CASE WHEN (to_jsonb(u) ->> 'card_enabled')::boolean THEN to_jsonb(u) ->> 'card_code' END AS card_code,
            to_jsonb(u) ->> 'card_show_contact' = 'true' AS shows_contact,
            EXISTS (SELECT 1 FROM volunteers v WHERE v.user_id = u.id) AS is_volunteer
       FROM users u
      WHERE u.id = ANY($1::uuid[]) AND ($2::text = '' OR u.full_name ILIKE '%' || $2 || '%' OR u.location ILIKE '%' || $2 || '%')
      ORDER BY u.is_member DESC, u.full_name
      LIMIT $3 OFFSET $4`,
    [here.map((p) => p.id), q, Math.min(Math.max(limit, 1), 60), Math.max(0, offset)],
  );
  // no Refer & Earn for a volunteer-only account (as on their shared card)
  const volunteerOnly = new Set(
    (await Promise.all(rows.filter((u) => u.referral_code && !u.is_member).map(async (u) => ((await isVolunteerOnly(u.id).catch(() => false)) ? u.id : null)))).filter(Boolean),
  );
  const [ranks, standing] = await Promise.all([ranksOf(rows.map((u) => u.id)).catch(() => new Map()), standingOf(rows.map((u) => u.id))]);
  return rows.map((u) => {
    const placeId = placeOfId.get(u.id);
    const path = placeId ? pathOf(index.bodies, placeId) : [];
    return {
      id: u.id,
      name: u.full_name,
      photoUrl: u.avatar_url ?? null,
      city: String(u.location ?? "").split(",")[0]?.trim() || null,
      // "Uttarakhand / Uttarkashi": where in the tree they are, below the country
      place: path.slice(1).map((b) => b.name).join(" / ") || null,
      placeId: placeId ?? null,
      // registered as a volunteer
      isVolunteer: Boolean(u.is_volunteer),
      verified: Boolean(u.is_verified),
      // only when they chose to show it, and only to someone signed in
      phone: withPhone && u.shows_contact ? (u.mobile ?? null) : null,
      ...standingFields(standing.get(u.id), u.is_volunteer),
      since: u.created_at,
      bio: u.bio ? String(u.bio).slice(0, 300) : null,
      // the links they put on their profile, their code (its QR opens the registration with it filled in), and their shared card
      links: u.social_links && typeof u.social_links === "object" ? u.social_links : {},
      referralCode: volunteerOnly.has(u.id) ? null : (u.referral_code ?? null),
      cardCode: u.card_code ?? null,
      // their referral rank, for the medal on their card
      rank: volunteerOnly.has(u.id) ? null : (ranks.get(u.id) ?? null),
      // they live here but serve in another place now: "Executive Member · Goa / North Goa / Bardez"
      movedTo: movedOf.get(u.id) ?? null,
    };
  });
}

/**
 * The card details of some people (the same that a place's "Devotees in" list shows): verified, city, since, what they wrote,
 * their links, referral code, shared card and rank. The phone number only to a signed-in viewer (`withPhone`) and only of those who
 * chose to show it ("show my phone and email" on their digital card).
 */
export async function personDetails(ids, { withPhone = false } = {}) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const rows = await sql(
    `SELECT u.id, u.location, u.mobile, u.is_member, u.is_verified, u.created_at, to_jsonb(u) ->> 'bio' AS bio,
            to_jsonb(u) -> 'social_links' AS social_links, to_jsonb(u) ->> 'referral_code' AS referral_code,
            CASE WHEN (to_jsonb(u) ->> 'card_enabled')::boolean THEN to_jsonb(u) ->> 'card_code' END AS card_code,
            to_jsonb(u) ->> 'card_show_contact' = 'true' AS shows_contact,
            EXISTS (SELECT 1 FROM volunteers v WHERE v.user_id = u.id) AS is_volunteer
       FROM users u WHERE u.id = ANY($1::uuid[]) AND u.deleted_at IS NULL`,
    [unique],
  );
  const volunteerOnly = new Set(
    (await Promise.all(rows.filter((u) => u.referral_code && !u.is_member).map(async (u) => ((await isVolunteerOnly(u.id).catch(() => false)) ? u.id : null)))).filter(Boolean),
  );
  const [ranks, standing] = await Promise.all([ranksOf(unique).catch(() => new Map()), standingOf(unique)]);
  return new Map(
    rows.map((u) => [
      u.id,
      {
        city: String(u.location ?? "").split(",")[0]?.trim() || null,
        location: u.location ?? null,
        verified: Boolean(u.is_verified),
        phone: withPhone && u.shows_contact ? (u.mobile ?? null) : null,
        ...standingFields(standing.get(u.id), u.is_volunteer),
        joined: u.created_at,
        about: u.bio ? String(u.bio).slice(0, 300) : null,
        links: u.social_links && typeof u.social_links === "object" ? u.social_links : {},
        referralCode: volunteerOnly.has(u.id) ? null : (u.referral_code ?? null),
        cardCode: u.card_code ?? null,
        rank: volunteerOnly.has(u.id) ? null : (ranks.get(u.id) ?? null),
      },
    ]),
  );
}

/** A signed-in person's own place: the path from the country down to it (ids), or an empty path when nothing matches. */
export async function myPlace(userId) {
  const [user] = await sql(`SELECT location, to_jsonb(u) ->> 'address' AS address FROM users u WHERE u.id = $1 AND u.deleted_at IS NULL`, [userId]);
  if (!user) return { path: [] };
  const index = await loadIndex();
  const place = placeOf(user, index);
  return { path: place ? pathOf(index.bodies, place.id).map((b) => b.id) : [] };
}
