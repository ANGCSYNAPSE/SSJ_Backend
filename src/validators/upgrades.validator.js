import { z } from "zod";
import { pointsField } from "./wallet.validator.js";

const optionalText = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);

/** A member asks to serve at a place (which gives the level) as a designation. Nothing is paid until the team approves. */
export const upgradeRequestSchema = z
  .object({
    level: z.string().trim().min(1).max(30),
    area: optionalText(160),
    designation: z.string().trim().min(1, "Choose a designation.").max(40),
    note: optionalText(1000),
  })
  .strict();

/** The member pays the fee the team set; `points` only says how many to use. */
export const upgradePaySchema = z.object({ points: pointsField }).strict();

/** The team approves a request and sets its fee in rupees (0 = no fee: the upgrade is done at once). */
export const upgradeAcceptSchema = z
  .object({
    amount: z.number().int().min(0).max(5_000_000),
    note: optionalText(1000),
  })
  .strict();

export const upgradeVerifySchema = z.object({
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

/** The admin's member levels, biggest first. */
export const upgradeLevelsSchema = z
  .object({
    levels: z
      .array(
        z
          .object({
            key: z.string().trim().regex(/^[a-z0-9_-]{2,30}$/, "A key is 2 to 30 small letters, digits, - or _."),
            name: z.string().trim().min(2).max(80),
            hindi: z.string().trim().max(80).nullable().optional(),
            price: z.number().int().min(0).max(5_000_000),
            enabled: z.boolean(),
            description: z.string().trim().max(500).nullable().optional(),
          })
          .strict(),
      )
      .min(1, "Keep at least one level.")
      .max(30),
  })
  .strict();

export const upgradeDecisionSchema = z.object({ note: z.string().trim().max(1000).optional() }).strict();
export const upgradeDeclineSchema = z.object({ reason: z.string().trim().min(5, "Give a reason (it is shown to the member).").max(1000) }).strict();
export const upgradeRecordSchema = z.object({ reference: z.string().trim().min(2, "Say how it was paid (cash, UPI reference...).").max(200) }).strict();
