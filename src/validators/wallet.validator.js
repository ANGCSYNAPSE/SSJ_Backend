import { z } from "zod";

const service = z.enum(["seva", "registration", "upgrade"]);

/** What a payment form asks before paying: the discount for this price (the server works it out). */
export const quoteQuerySchema = z.object({
  service,
  price: z.coerce.number().positive().max(10_000_000),
  points: z.coerce.number().int().min(0).max(100_000_000).optional(),
});

/** Points a person chooses to use on a payment (optional on every payment form). */
export const pointsField = z.number().int().min(0).max(100_000_000).optional();

/** The admin's settings for spending points. */
export const redemptionConfigSchema = z
  .object({
    pointsPerRupee: z.number().int().min(1).max(10_000),
    minPoints: z.number().int().min(0).max(1_000_000),
    maxPointsPerOrder: z.number().int().min(1).max(100_000_000),
    reserveMinutes: z.number().int().min(5).max(24 * 60),
    services: z.record(service, z.object({ enabled: z.boolean(), maxPercent: z.number().min(0).max(100) }).strict()),
  })
  .strict();

/** The admin gives points back for a cancelled order (a seva refunded outside the admin panel, for example). */
export const restorePointsSchema = z
  .object({
    service,
    orderId: z.string().trim().min(1).max(255),
    share: z.number().min(0.01).max(1).default(1),
    reason: z.string().trim().min(5, "Give a reason.").max(500),
  })
  .strict();
