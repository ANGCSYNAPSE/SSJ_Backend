import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../utils/ApiError.js";

const label = z.string().trim().min(1).max(300);
const field = z.object({
  label,
  type: z.enum(["state","city","photo","work","document","bookings","section","text","textarea","number","email","tel","date","url","choice","checks","checkbox","events","photos","videos"]),
  half: z.boolean().optional(),
  placeholder: z.string().max(500).optional(),
  required: z.boolean().optional(),
  help: z.string().trim().max(500).optional(),
  options: z.array(label).max(50).optional(),
}).strict().refine(f => !["choice","checks"].includes(f.type) ||
  (f.options?.length >= 2 && new Set(f.options).size === f.options.length), "Enter at least two distinct choices.");

/** The role icons the website and the admin both draw (Role Manager). */
export const ROLE_ICONS = ["mic","music","guitar","drum","piano","headphones","speaker","lightbulb","palette","brush","camera","drama",
  "sparkles","flower","flame","landmark","bed","users","printer","utensils","star","crown","heart","book","feather","footprints","megaphone","video","sun","gem","theater"];
/** The colour themes a role's form, public page and profile take. */
export const ROLE_THEMES = ["saffron","stage","midnight","rose","lotus","royal","emerald","sky","earth"];
/** Where a role is listed on the website. */
export const ROLE_GROUPS = ["artists","services","places","organisations"];

const showcaseSchema = z.object({
  listed: z.boolean(), gallery: z.boolean(), videos: z.boolean(), events: z.boolean(), socials: z.boolean(),
  playlist: z.boolean(), achievements: z.boolean(), bookings: z.boolean(),
  photos: z.number().int().min(0).max(12), clips: z.number().int().min(0).max(6),
}).strict();
export const DEFAULT_SHOWCASE = { listed: true, gallery: true, videos: true, events: true, socials: true, playlist: true, achievements: true, bookings: false, photos: 2, clips: 2 };

export const formSchema = z.object({
  id: z.string().uuid().optional(),
  revision: z.number().int().positive().optional(),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500),
  position: z.number().int().min(0).max(9999),
  artist_group: z.boolean().default(true),
  active: z.boolean(),
  name_hi: z.string().trim().max(80).nullable().optional(),
  icon: z.enum(ROLE_ICONS).optional(),
  theme: z.enum(ROLE_THEMES).optional(),
  role_group: z.enum(ROLE_GROUPS).optional(),
  subtypes: z.array(z.string().trim().min(1).max(60)).max(30)
    .refine(list => new Set(list.map(s => s.toLowerCase())).size === list.length, "Two kinds have the same name.").optional(),
  showcase: showcaseSchema.optional(),
  fields: z.array(field).max(100),
}).strict();

const text = z.string().trim().min(1);
const media = z.string().max(2048).regex(/^(https:\/\/[^\s]+|\/uploads\/[^\s]+)$/);
const link = z.string().trim().max(2048).url().regex(/^https:\/\//i, "Use a link that starts with https://");
const optionalLink = z.union([link, z.literal("")]).optional();

/**
 * What a person shows on their profile, asked in the steps every role adds after its own questions: their kinds, past and
 * upcoming events, a small gallery, their links, a playlist and their achievements. Each item gets an id here, so the team
 * can hide one item and approve the rest.
 */
export const showcaseInput = z.object({
  // the picture across the top of their page, and the line under their name
  cover: media.optional(),
  photo: media.optional(),
  tagline: z.string().trim().max(120).optional(),
  kinds: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  events: z.array(z.object({
    when: z.enum(["past", "upcoming"]), name: text.max(150), date: z.string().date(), place: text.max(200),
    poster: media.optional(), note: z.string().trim().max(300).optional(),
  }).strict()).max(20).default([]),
  photos: z.array(z.object({ url: media, caption: z.string().trim().max(120).optional() }).strict()).max(12).default([]),
  videos: z.array(z.object({ url: z.union([media, link]), title: z.string().trim().max(120).optional() }).strict()).max(6).default([]),
  socials: z.object({ youtube: optionalLink, instagram: optionalLink, facebook: optionalLink, spotify: optionalLink, website: optionalLink }).strict().default({}),
  playlist: z.array(z.object({ title: text.max(120), url: link }).strict()).max(10).default([]),
  achievements: z.array(z.object({ title: text.max(150), year: z.string().regex(/^(19|20)\d\d$/).optional() }).strict()).max(15).default([]),
}).strict();

export const submissionSchema = z.object({
  revision: z.number().int().positive(),
  answers: z.array(z.unknown()).max(100),
  shareMedia: z.boolean().default(false),
  showcase: showcaseInput.optional(),
}).strict();

/** The answer kinds the showcase steps ask instead, so a form's own question of that kind is not asked twice. */
export function coveredTypes(form) {
  const show = { ...DEFAULT_SHOWCASE, ...(form.showcase ?? {}) };
  return new Set([show.events && "events", show.gallery && "photos", show.videos && "videos"].filter(Boolean));
}

/** Checks a showcase against the role (its kinds, its limits, the parts it shows) and gives every item an id. */
export function showcaseOf(form, input) {
  const show = { ...DEFAULT_SHOWCASE, ...(form.showcase ?? {}) };
  const s = showcaseInput.parse(input ?? {});
  const allowed = new Map((Array.isArray(form.subtypes) ? form.subtypes : []).map((k) => [k.toLowerCase(), k]));
  const kinds = [...new Set(s.kinds.map((k) => allowed.get(k.toLowerCase())).filter(Boolean))];
  if (allowed.size && s.kinds.length && !kinds.length) throw ApiError.badRequest("Choose from the kinds listed for " + form.name);
  if (allowed.size && !kinds.length) throw ApiError.badRequest("Choose at least one kind of " + form.name);
  if (s.photos.length > show.photos) throw ApiError.badRequest(`Add up to ${show.photos} photos.`);
  if (s.videos.length > show.clips) throw ApiError.badRequest(`Add up to ${show.clips} videos.`);
  const ids = (list) => list.map((item) => ({ id: randomUUID(), ...item, hidden: false }));
  const socials = Object.fromEntries(Object.entries(s.socials).filter(([, v]) => v));
  return {
    ...(s.cover ? { cover: s.cover } : {}),
    ...(s.photo ? { photo: s.photo } : {}),
    ...(s.tagline ? { tagline: s.tagline } : {}),
    kinds,
    events: show.events ? ids(s.events).sort((a, b) => a.date.localeCompare(b.date)) : [],
    photos: show.gallery ? ids(s.photos) : [],
    videos: show.videos ? ids(s.videos) : [],
    socials: show.socials ? socials : {},
    hiddenSocials: [],
    playlist: show.playlist ? ids(s.playlist) : [],
    achievements: show.achievements ? ids(s.achievements) : [],
  };
}

/** The parts of a showcase the team can hide item by item. */
export const SHOWCASE_LISTS = ["events", "photos", "videos", "playlist", "achievements"];

/** What makes two items of a showcase the same item, so a change that keeps it keeps the team's choice for it. */
const SAME = {
  events: (e) => [e.name, e.date, e.place].join("|").toLowerCase(),
  photos: (p) => p.url, videos: (v) => v.url, playlist: (p) => p.url,
  achievements: (a) => [a.title, a.year ?? ""].join("|").toLowerCase(),
};

/**
 * A changed showcase, ready to go live: each item the team had hidden stays hidden if it is still there, and so does each
 * hidden link that was not changed. New items start shown (the team has just looked at them).
 */
export function carryHidden(draft, live) {
  const out = { ...draft };
  for (const part of SHOWCASE_LISTS) {
    const hidden = new Set((live?.[part] ?? []).filter((x) => x.hidden).map(SAME[part]));
    out[part] = (draft[part] ?? []).map((x) => ({ ...x, hidden: hidden.has(SAME[part](x)) }));
  }
  out.hiddenSocials = (live?.hiddenSocials ?? []).filter((k) => draft.socials?.[k] && draft.socials[k] === live?.socials?.[k]);
  delete out.sentAt;
  return out;
}

/** What of a showcase the public may see: nothing hidden by the team, and photos and videos only with the person's consent. */
export function publicShowcase(showcase, shareMedia, parts = DEFAULT_SHOWCASE) {
  if (!showcase) return null;
  const shown = (list) => (Array.isArray(list) ? list.filter((item) => !item.hidden).map(({ hidden: _h, ...item }) => item) : []);
  const hiddenSocials = new Set(showcase.hiddenSocials ?? []);
  const show = { ...DEFAULT_SHOWCASE, ...parts };
  return {
    // the cover is their upload: shown only with their consent
    ...(shareMedia && showcase.cover ? { cover: showcase.cover } : {}),
    ...(shareMedia && showcase.photo ? { photo: showcase.photo } : {}),
    ...(showcase.tagline ? { tagline: showcase.tagline } : {}),
    kinds: showcase.kinds ?? [],
    // a poster is their upload too: shown only with their consent
    events: show.events ? shown(showcase.events).map(({ poster, ...e }) => (shareMedia && poster ? { ...e, poster } : e)) : [],
    photos: show.gallery && shareMedia ? shown(showcase.photos) : [],
    videos: show.videos && shareMedia ? shown(showcase.videos) : [],
    socials: show.socials ? Object.fromEntries(Object.entries(showcase.socials ?? {}).filter(([k]) => !hiddenSocials.has(k))) : {},
    playlist: show.playlist ? shown(showcase.playlist) : [],
    achievements: show.achievements ? shown(showcase.achievements) : [],
  };
}
const rules = {
  state: text.max(100), city: text.max(100),
  photo: z.array(media).length(1), document: z.array(media).length(1), work: z.array(media).min(1).max(5),
  bookings: z.array(z.object({
    date: z.string().date(), start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  }).strict().refine(b => b.start < b.end)).min(1).max(366),
  text: text.max(250), textarea: text.max(4000), number: z.string().regex(/^\d{1,12}$/),
  date: z.string().date(), email: text.email().max(254), tel: text.regex(/^[+\d ()-]{7,25}$/),
  url: text.url().regex(/^https?:\/\//i).max(2048), checkbox: z.literal(true),
  events: z.array(z.object({ name: text.max(150), date: z.string().date(), place: text.max(200) }).strict()).min(1).max(20),
  photos: z.array(media).min(1).max(8), videos: z.array(media).min(1).max(8),
};

export function snapshot(form, input) {
  if (form.revision !== input.revision || input.answers.length !== form.fields.length)
    throw ApiError.conflict("The form changed. Reopen Upgrade Profile to use the latest version.");
  const covered = input.showcase ? coveredTypes(form) : new Set();
  const answers = form.fields.map((f, index) => {
    const value = input.answers[index];
    if (f.type === "section") return null;
    // asked in the showcase steps instead
    if (covered.has(f.type) && (value == null || (Array.isArray(value) && !value.length))) return null;
    if (value == null || value === false || value === "" || (Array.isArray(value) && !value.length)) {
      if (f.required) throw ApiError.badRequest("Please complete " + f.label);
      return null;
    }
    let rule = rules[f.type];
    if (f.type === "choice") rule = z.enum(f.options);
    if (f.type === "checks") rule = z.array(z.enum(f.options)).max(f.options.length).refine(a => new Set(a).size === a.length);
    const parsed = rule.safeParse(value);
    if (!parsed.success) throw ApiError.badRequest("Check your answer for " + f.label);
    return parsed.data;
  });
  const saved = { revision: form.revision, fields: form.fields, answers, shareMedia: input.shareMedia };
  // a role with kinds always asks for them; the rest of the showcase is optional
  if (input.showcase || (Array.isArray(form.subtypes) && form.subtypes.length)) saved.showcase = showcaseOf(form, input.showcase);
  return saved;
}

/** What the website needs to show a role: its names, look, group, kinds and what its profiles show. */
export function roleCard(f) {
  return {
    id: f.id, name: f.name, nameHi: f.name_hi ?? null, description: f.description ?? "", category: f.category ?? null,
    icon: f.icon ?? "sparkles", theme: f.theme ?? "saffron", group: f.role_group ?? (f.artist_group ? "artists" : "places"),
    subtypes: Array.isArray(f.subtypes) ? f.subtypes : [], showcase: { ...DEFAULT_SHOWCASE, ...(f.showcase ?? {}) }, position: f.position,
  };
}

/** Only approved artist names, specialties, booked windows and consented media go to the directory. */
export function artistListing(row) {
  const { fields, answers, shareMedia } = row.submission;
  const collect = (...types) => fields.flatMap((field, i) =>
    types.includes(field.type) && Array.isArray(answers[i]) ? answers[i] : []);
  const bookings = collect("bookings").sort((a,b) => (a.date + a.start).localeCompare(b.date + b.start));
  // the one answer of a type (their state, their city); their story only from a question that asks for it, so a long
  // answer such as an address never shows
  const first = (type, label) => {
    const i = fields.findIndex((f, j) => f.type === type && (!label || label.test(f.label ?? "")) && typeof answers[j] === "string" && answers[j].trim());
    return i < 0 ? undefined : answers[i].trim();
  };
  const showcase = publicShowcase(row.submission.showcase, shareMedia, row.showcase);
  // events asked as questions of the form (before the showcase steps) still show, as past or upcoming by their date
  const today = new Date().toISOString().slice(0, 10);
  const asked = collect("events").map((e, i) => ({ id: `q${i}`, when: e.date >= today ? "upcoming" : "past", name: e.name, date: e.date, place: e.place }));
  if (showcase && !showcase.events.length && asked.length && (row.showcase?.events ?? true)) showcase.events = asked.sort((a, b) => a.date.localeCompare(b.date));
  return {
    id: row.id, ownerName: row.full_name, primarySpecialty: row.role, createdAt: row.created_at,
    bookings, workFiles: shareMedia ? collect("work","photos","videos") : [],
    profilePhoto: shareMedia ? collect("photo")[0] : undefined,
    state: first("state"), city: first("city"), bio: first("textarea", /about|bio|story|journey|introduc|describe|yourself|परिचय|बारे/i),
    showcase, kinds: showcase?.kinds ?? [],
    roleId: row.form_id ?? null, roleGroup: row.role_group ?? "artists",
    icon: row.icon, theme: row.theme, roleNameHi: row.name_hi ?? null,
  };
}
