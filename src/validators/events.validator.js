import { z } from "zod";
import { cleanHtml } from "../utils/cleanHtml.js";

/** Optional text that an edit can also empty: left out = unchanged, blank = removed. */
const text = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v || null));
const when = z.string().datetime({ offset: true }).nullable().optional();
const count = z.number().int().min(0).max(100_000);

/**
 * Who is told when an event is published. Several may be chosen; `audienceUsers` adds people by name, and "team" adds the
 * team members `audienceTeam` describes (by team, designation and body).
 */
export const AUDIENCES = ["all", "paid_devotees", "volunteers", "artists", "team"];
const audienceTeam = z
  .object({
    teams: z.array(z.enum(["management", "national", "international", "patrons"])).max(4).default([]),
    designationIds: z.array(z.string().uuid()).max(100).default([]),
    bodyId: z.string().uuid().nullable().default(null),
  })
  .strict()
  .refine((t) => t.teams.length > 0 || t.designationIds.length > 0 || Boolean(t.bodyId), "Choose a team, a designation or a body.");

const eventFields = {
  title: z.string().trim().min(1, "Give the event a title.").max(255),
  description: z.string().trim().min(1, "Describe the event.").transform(cleanHtml),
  image: z.string().trim().max(1000).nullable().optional(),
  gallery: z.array(z.string().trim().min(1).max(1000)).max(30), // a full address, or a path the uploads service gave
  type: z.string().trim().min(1, "Choose a category.").max(100),
  location: z.string().trim().min(1, "Say where it is.").max(255),
  venueAddress: text(1000),
  state: text(80),
  city: text(80),
  area: text(120),
  startDate: z.string().datetime({ offset: true }),
  endDate: when,
  registrationOpensAt: when,
  registrationClosesAt: when,
  registrationLimit: z.number().int().positive().max(1_000_000).nullable().optional(),
  organizerName: text(255),
  contactNumber: text(80),
  instructions: text(5000),
  eligibility: text(2000),
  volunteersNeeded: count,
  artistsNeeded: count,
  allowAttendees: z.boolean(),
  audience: z.array(z.preprocess((v) => (v === "members" ? "paid_devotees" : v), z.enum(AUDIENCES))).max(AUDIENCES.length),
  audienceUsers: z.array(z.string().uuid()).max(5000),
  audienceTeam: audienceTeam.nullable().optional(),
  approvalMode: z.enum(["manual", "auto"]),
  customFields: z.array(z.object({ label: z.string().trim().min(1).max(80), value: z.string().trim().max(500) }).strict()).max(20),
  certificateRule: z.enum(["none", "enrolled", "participated", "attended", "completed"]),
  reviewsEnabled: z.boolean(),
  // what visitors see: draft (only the team), published (from publishAt, if given), cancelled
  status: z.enum(["draft", "published", "cancelled"]),
  publishAt: when,
  cancelReason: text(1000),
  // the page's address and search details
  slug: z.string().trim().regex(/^[a-z0-9-]+$/, "Use small letters, numbers and dashes.").max(255).nullable().optional(),
  metaTitle: text(60),
  metaDescription: text(160),
  focusKeywords: z.array(z.string().trim().min(1)).max(20),
  isIndexed: z.boolean(),
};

const checkDates = (v, ctx) => {
  const at = (s) => (s ? new Date(s).getTime() : null);
  if (v.endDate && v.startDate && at(v.endDate) < at(v.startDate)) ctx.addIssue({ code: "custom", path: ["endDate"], message: "The event cannot end before it starts." });
  if (v.registrationOpensAt && v.registrationClosesAt && at(v.registrationClosesAt) < at(v.registrationOpensAt)) {
    ctx.addIssue({ code: "custom", path: ["registrationClosesAt"], message: "Registration cannot close before it opens." });
  }
};

export const createEventSchema = z
  .object({
    ...eventFields,
    gallery: eventFields.gallery.default([]),
    volunteersNeeded: count.default(0),
    artistsNeeded: count.default(0),
    allowAttendees: z.boolean().default(true),
    audience: eventFields.audience.default(["all"]),
    audienceUsers: eventFields.audienceUsers.default([]),
    approvalMode: eventFields.approvalMode.default("manual"),
    customFields: eventFields.customFields.default([]),
    certificateRule: eventFields.certificateRule.default("none"),
    reviewsEnabled: z.boolean().default(true),
    status: eventFields.status.default("draft"),
    focusKeywords: eventFields.focusKeywords.default([]),
    isIndexed: z.boolean().default(true),
    // older admin screens send this instead of a status
    isPublished: z.boolean().optional(),
  })
  .superRefine(checkDates);

export const updateEventSchema = z
  .object({ ...eventFields, isPublished: z.boolean() })
  .partial()
  .superRefine(checkDates);

/** Joining an event. */
export const joinEventSchema = z
  .object({
    role: z.enum(["attendee", "volunteer", "artist"]).default("attendee"),
    note: z.string().trim().max(500).optional(),
    performanceType: z.string().trim().max(120).optional(),
  })
  .strict();

/** The team deciding on one registration. */
export const reviewRegistrationSchema = z
  .object({
    status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
    attendance: z.enum(["unknown", "present", "absent"]).optional(),
    adminNote: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change.");

export const bulkRegistrationsSchema = z
  .object({
    ids: z.array(z.string().uuid()).min(1).max(1000),
    status: z.enum(["approved", "rejected"]).optional(),
    attendance: z.enum(["unknown", "present", "absent"]).optional(),
  })
  .strict()
  .refine((v) => v.status || v.attendance, "Nothing to change.");

export const reviewSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    body: z.string().trim().max(2000).optional(),
    images: z.array(z.string().trim().min(1).max(1000)).max(6).default([]),
  })
  .strict();

export const moderateReviewSchema = z.object({ status: z.enum(["pending", "published", "hidden"]) }).strict();

export const issueCertificatesSchema = z.object({ registrationIds: z.array(z.string().uuid()).max(5000).optional() }).strict();

export const revokeCertificateSchema = z.object({ reason: z.string().trim().min(3, "Give a reason.").max(500) }).strict();

/** The old public volunteer form (kept for links that still point to it). */
export const createEventVolunteerSchema = z.object({
  fullName: z.string().trim().min(2),
  email: z.string().trim().email(),
  phone: z.string().trim().min(7),
  message: z.string().optional(),
});
