import { z } from "zod";

/** A role not in the list, as the person names it. */
export const customRoleSchema = z.object({
  role: z.string().trim().min(2, "Name the role (at least 2 letters).").max(80, "Keep the role name under 80 letters."),
  about: z.string().trim().max(1000, "Keep it under 1000 letters.").optional().default(""),
});

/** The team's answer to one. */
export const customRoleDecisionSchema = z.object({
  action: z.enum(["approve", "decline"]),
  note: z.string().trim().max(500).optional(),
});

export const customRoleListQuerySchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "cancelled", "all"]).optional().default("pending"),
});
