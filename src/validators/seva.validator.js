import { z } from "zod";

const id = z.string().uuid();
const text = (max) => z.string().trim().max(max).nullable().optional().transform((v) => (v === undefined ? undefined : v || null));
const category = z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,60}$/, "Choose a kind of seva.");
const fileUrl = z.string().trim().max(1000).regex(/^(https:\/\/|\/)/, "Upload the file first.");
const when = z.string().datetime({ offset: true });
const dailyRecurrence = z
  .object({
    frequency: z.literal("daily"),
    occurrences: z.number().int().min(2).max(366),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/),
  })
  .strict()
  .refine((value) => value.time.slice(0, 5) < value.time.slice(6), "The daily seva must end after it starts.");

const activityFields = {
  title: z.string().trim().min(3, "Name the seva.").max(200),
  category,
  description: text(5000),
  location: text(255),
  city: text(100),
  startsAt: when,
  endsAt: when.nullable(),
  capacity: z.number().int().min(1).max(100_000).nullable(),
  points: z.number().int().min(0).max(100_000),
  givesCertificate: z.boolean(),
  imageUrl: fileUrl.nullable().optional().transform((v) => v || null),
  contact: text(160),
  sevaBy: text(120),
  status: z.enum(["draft", "open", "closed", "cancelled"]),
  recurrence: dailyRecurrence.nullable(),
  /** Tell people about it once it opens: approved volunteers, every account, or nobody. */
  announce: z.enum(["none", "volunteers", "everyone"]).optional(),
};
const endsAfterStart = (a) => !a.endsAt || !a.startsAt || new Date(a.endsAt) >= new Date(a.startsAt);

export const activitySchema = z
  .object(activityFields)
  .partial({ description: true, location: true, city: true, endsAt: true, capacity: true, points: true, givesCertificate: true, imageUrl: true, contact: true, status: true, recurrence: true })
  .strict()
  .refine(endsAfterStart, { message: "It must end after it starts.", path: ["endsAt"] });
export const updateActivitySchema = z.object(activityFields).partial().strict().refine(endsAfterStart, { message: "It must end after it starts.", path: ["endsAt"] });

export const joinSchema = z.object({ note: z.string().trim().max(500).optional() }).strict();

const today = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
export const reportSchema = z
  .object({
    title: z.string().trim().min(3, "Say what seva you did.").max(200),
    category,
    location: text(255),
    sevaDate: z
      .string()
      .date()
      .refine((d) => d <= today(), "A seva cannot be in the future.")
      .refine((d) => new Date(d) >= new Date(Date.now() - 366 * 24 * 3600 * 1000), "Report seva from the last year."),
    hours: z.number().positive().max(240).nullable().optional(),
    description: z.string().trim().min(10, "Describe the seva in a few words.").max(2000),
    photos: z.array(fileUrl).max(5).default([]),
  })
  .strict();

export const verifySchema = z
  .object({
    ids: z.array(id).min(1).max(2000),
    /** Points for each (left out: the activity's own). */
    points: z.number().int().min(0).max(100_000).optional(),
    /** Issue a certificate (left out: as the activity says; none for seva reported on one's own). */
    certificate: z.boolean().optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const noteSchema = z.object({ note: z.string().trim().min(3, "Say why.").max(500) }).strict();

export const participationQuerySchema = z
  .object({
    status: z.enum(["waiting", "joined", "reported", "verified", "not_verified", "cancelled"]).optional(),
    activityId: id.optional(),
    q: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();
