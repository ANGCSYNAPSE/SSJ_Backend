import { pointsField } from "./wallet.validator.js";
import { z } from "zod";
import { rangeOk } from "../services/sevaSchedule.service.js";

const isoDay = z.string().trim().date("Choose a valid date.");
const dateList = z.array(isoDay).min(1).max(366)
  .refine((dates) => new Set(dates).size === dates.length, "Choose each day only once.")
  .refine((dates) => {
    const sorted = [...dates].sort();
    return Date.parse(sorted.at(-1)) - Date.parse(sorted[0]) <= 365 * 86400000;
  }, "Choose seva dates within a 366-day period.");
const indiaToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
/** A time range, "12:00-15:00" (start before end). */
const timeRange = z.string().trim().refine(rangeOk, "Choose a time range, e.g. 12:00-15:00.");

/** Optional free text: blank becomes "not given". */
const text = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

export const createDonationOrderSchema = z.object({
  amount: z.number().positive("amount must be a positive number of rupees").max(10_000_000, "amount is too large"),
  // points the signed-in person chooses to spend on this seva (optional; the server works out the discount itself)
  points: pointsField,
  cause: z.string().trim().min(1).max(255),
  donorName: z.string().trim().min(2),
  email: z.string().trim().email().optional(),
  phone: z.string().trim().min(7).optional(),
  anonymous: z.boolean().default(false),
  wantReceipt: z.boolean().default(true),
  // Give Seva (all optional; the ordinary donation page sends none of them).
  sevaType: z.string().trim().regex(/^[a-z0-9-]{1,60}$/, "invalid seva").optional(),
  occasion: text(60),
  dedicatedTo: text(120),
  message: text(500),
  instructions: text(900),
  gotra: text(60),
  attend: z.enum(["yes", "maybe", "no"]).optional(),
  witness: z.enum(["none", "photos", "video", "live"]).optional(),
  witnessTime: z.enum(["morning", "afternoon", "evening"]).optional(),
  videoNumber: z
    .string()
    .trim()
    .regex(/^[+\d][\d\s-]{6,19}$/, "videoNumber must be a phone number")
    .optional(),
  updates: z.enum(["whatsapp", "call", "email", "none"]).optional(),
  preferredDate: isoDay.optional(),
  preferredDates: dateList.optional(),
  // the time range they would like it done in, with preferredDate ("any" = whenever suits the team)
  preferredTime: z.union([timeRange, z.literal("any")]).optional(),
  city: text(80),
  payMethod: z.enum(["any", "upi", "card", "netbanking", "wallet"]).optional(),
}).superRefine((input, ctx) => {
  if (input.preferredDates?.length && input.preferredDate && input.preferredDate !== [...input.preferredDates].sort()[0]) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["preferredDate"], message: "The preferred date must be the first selected day." });
  }
  const dates = input.preferredDates ?? (input.preferredDate ? [input.preferredDate] : []);
  const today = indiaToday();
  if (dates.some((day) => day < today)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["preferredDates"], message: "Seva dates cannot be in the past." });
  }
});

export const sevaAvailabilitySchema = z.object({
  dates: dateList,
  time: timeRange,
});

/** What is booked for a seva: from a day, for up to 31 days. */
export const publicCalendarQuerySchema = z.object({
  from: isoDay,
  days: z.coerce.number().int().min(1).max(31).optional(),
});

export const sevaScheduleQuerySchema = z.object({
  seva: z.string().trim().regex(/^[a-z0-9-]{1,60}$/, "invalid seva"),
  from: isoDay,
  days: z.coerce.number().int().min(1).max(31).default(31),
});

/** The team sets the day and time of a seva, and approves it. */
export const scheduleSevaSchema = z
  .object({
    date: isoDay.optional(),
    dates: dateList.optional(),
    time: timeRange,
    note: z.string().trim().max(300).optional().transform((v) => v || undefined),
  })
  .strict()
  .refine((input) => Boolean(input.date) !== Boolean(input.dates?.length), "Provide one day or a list of days.");

export const verifyDonationSchema = z.object({
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

/* ───────── What the team can do with a seva (admin) ───────── */

const sevaSlug = z.string().trim().regex(/^[a-z0-9-]{1,60}$/, "invalid seva");
const amount = z.coerce.number().positive("Enter the amount received.").max(10_000_000, "That amount is too large.");
/** A day that has already come (a seva is recorded after it is received). */
const pastDay = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date.")
  .refine((v) => new Date(`${v}T00:00:00+05:30`).getTime() <= Date.now(), "The date cannot be in the future.");
const method = z.enum(["cash", "upi", "bank", "cheque", "other"]);
/** Optional text that an edit can also empty: left out = unchanged, blank = removed. */
const editable = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v || null));
const optionalEmail = z
  .union([z.string().trim().email("Enter a proper email address."), z.literal("")])
  .nullable()
  .optional()
  .transform((v) => (v === undefined ? undefined : v || null));

const sevaFields = {
  userId: z.string().uuid().nullable().optional(),
  donorName: z.string().trim().min(2, "Enter the devotee's name.").max(120),
  email: optionalEmail,
  phone: editable(30),
  cause: z.string().trim().min(2, "Enter the seva's title.").max(255),
  sevaType: sevaSlug.nullable().optional(),
  message: editable(500),
  dedicatedTo: editable(120),
  city: editable(80),
  anonymous: z.boolean(),
  showOnSite: z.boolean(),
  publicTitle: editable(120),
  publicName: editable(120),
  publicWish: editable(200),
  adminNote: editable(500),
};

export const recordSevaSchema = z.object({
  ...sevaFields,
  anonymous: z.boolean().default(false),
  showOnSite: z.boolean().default(true),
  amount,
  receivedOn: pastDay.optional(),
  method: method.default("cash"),
  reference: editable(120),
  sendReceipt: z.boolean().default(false),
});

/** Every field is optional. The money details are for sevas the team recorded; the route refuses them for online ones. */
export const editSevaSchema = z
  .object({ ...sevaFields, amount, receivedOn: pastDay, method, reference: editable(120) })
  .partial()
  .strict();

/* ───────── The "Give Seva" cards (admin) ───────── */

export const sevaSlugSchema = sevaSlug;

/** The symbols the website can draw on a seva card (SSJ: components/seva/DharmaIcons). */
export const SEVA_ICONS = ["thali", "cow", "book", "kalash", "paduka", "health", "ambulance", "elder", "shelter", "diya"];
const hex = z.string().regex(/^#[0-9a-f]{6}$/i, "Choose a colour.");

const words = (min, max, message) => z.string().trim().min(min, message).max(max, `Keep it within ${max} letters.`);

/** One seva's changes. Everything is optional: what is left out stays as the website has it. */
export const sevaCardSchema = z
  .object({
    // Printed on receipts, whose fonts have Latin letters only.
    title: words(2, 60, "Write the seva's name.").regex(/^[\x20-\x7E\u00A0-\u00FF]+$/, "Use English letters: the name is printed on receipts."),
    hindi: words(2, 60, "Write the Hindi name."),
    about: words(10, 600, "Write a sentence about this seva."),
    offerings: z
      .array(
        z
          .object({
            amount: z
              .number({ invalid_type_error: "Enter an amount." })
              .int("Use whole rupees.")
              .min(11, "The smallest amount is ₹11.")
              .max(1_000_000, "The largest amount is ₹10,00,000."),
            label: words(2, 80, "Say what this amount goes towards."),
          })
          .strict(),
      )
      .min(1, "Keep at least one amount.")
      .max(6, "Six amounts at most.")
      .refine((list) => new Set(list.map((o) => o.amount)).size === list.length, "Each amount should appear once."),
    /* Only for a card the team adds (the website's own cards keep their line, symbol and colours). */
    custom: z.literal(true),
    tagline: words(2, 80, "Write a short line for the card."),
    icon: z.enum(SEVA_ICONS),
    tone: z.tuple([hex, hex]),
  })
  .partial()
  .strict()
  .superRefine((card, ctx) => {
    if (!card.custom) return;
    // a new card needs everything the website shows
    for (const [field, message] of [["title", "Write the seva's name."], ["hindi", "Write the Hindi name."], ["about", "Write a sentence about this seva."], ["offerings", "Add at least one amount."]]) {
      if (card[field] === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    }
  });

/** The team's time slots for one seva (or "default"): at most 12, each a range with a short name and a limit (0 = none). */
export const sevaSlotsKeySchema = z.string().trim().regex(/^(default|[a-z0-9-]{1,60})$/, "invalid seva");
export const sevaSlotsSchema = z
  .object({
    slots: z
      .array(
        z.object({
          time: timeRange,
          label: z.string().trim().max(40, "Keep the name within 40 letters.").default(""),
          capacity: z.coerce.number().int().min(0).max(10000).default(0),
        }),
      )
      .max(12, "At most 12 slots.")
      .refine((list) => new Set(list.map((s) => s.time)).size === list.length, "Two slots have the same time."),
  })
  .strict();
