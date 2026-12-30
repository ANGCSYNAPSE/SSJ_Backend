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

export const formSchema = z.object({
  id: z.string().uuid().optional(),
  revision: z.number().int().positive().optional(),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500),
  position: z.number().int().min(0).max(9999),
  artist_group: z.boolean().default(true),
  active: z.boolean(),
  fields: z.array(field).max(100),
}).strict();

export const submissionSchema = z.object({
  revision: z.number().int().positive(),
  answers: z.array(z.unknown()).max(100),
  shareMedia: z.boolean().default(false),
}).strict();

const text = z.string().trim().min(1);
const media = z.string().max(2048).regex(/^(https:\/\/[^\s]+|\/uploads\/[^\s]+)$/);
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
  const answers = form.fields.map((f, index) => {
    const value = input.answers[index];
    if (f.type === "section") return null;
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
  return { revision: form.revision, fields: form.fields, answers, shareMedia: input.shareMedia };
}

/** Only approved artist names, specialties, booked windows and consented media go to the directory. */
export function artistListing(row) {
  const { fields, answers, shareMedia } = row.submission;
  const collect = (...types) => fields.flatMap((field, i) =>
    types.includes(field.type) && Array.isArray(answers[i]) ? answers[i] : []);
  const bookings = collect("bookings").sort((a,b) => (a.date + a.start).localeCompare(b.date + b.start));
  return {
    id: row.id, ownerName: row.full_name, primarySpecialty: row.role, createdAt: row.created_at,
    bookings, workFiles: shareMedia ? collect("work","photos","videos") : [],
    profilePhoto: shareMedia ? collect("photo")[0] : undefined,
  };
}
