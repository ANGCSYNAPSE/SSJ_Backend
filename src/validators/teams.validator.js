import { z } from "zod";

const id = z.string().uuid();
const text = (max) => z.string().trim().max(max).nullable().optional().transform((v) => (v === undefined ? undefined : v || null));
const list = (max, each = 200) => z.array(z.string().trim().min(1).max(each)).max(max);
const rupees = z.number().int().min(0).max(100_000_000);
export const TEAM_KEYS = ["management", "national", "international", "patrons"];
export const PAYMENT_METHODS = ["cash", "upi", "bank_transfer", "card", "cheque", "online_gateway", "other"];

export const bodySchema = z
  .object({
    parentId: id,
    name: z.string().trim().min(1, "Name the body.").max(160),
    type: z.string().trim().min(1, "Choose its type.").max(40),
    description: text(1000),
    sortOrder: z.number().int().min(0).max(100_000).default(0),
  })
  .strict();

export const updateBodySchema = z
  .object({
    parentId: id,
    name: z.string().trim().min(1).max(160),
    type: z.string().trim().min(1).max(40),
    description: text(1000),
    sortOrder: z.number().int().min(0).max(100_000),
    isActive: z.boolean(),
  })
  .partial()
  .strict();

export const planSchema = z
  .object({
    name: z.string().trim().min(1, "Name the category.").max(80),
    fee: rupees,
    description: text(1000),
    benefits: list(30, 300).default([]),
    eligibility: text(1000),
    sortOrder: z.number().int().min(0).max(1000).default(0),
    isActive: z.boolean().default(true),
  })
  .strict();

export const designationSchema = z
  .object({
    name: z.string().trim().min(1, "Name the designation.").max(120),
    teams: z.array(z.enum(TEAM_KEYS)).min(1, "Choose at least one team."),
    bodyTypes: list(40, 40).default([]),
    fee: rupees,
    requiresApproval: z.boolean().default(true),
    vacancies: z.number().int().min(0).max(100_000).nullable().optional(),
    eligiblePlans: z.array(id).max(20).default([]),
    responsibilities: text(2000),
    benefits: list(30, 300).default([]),
    validityMonths: z.number().int().min(1).max(600).nullable().optional(),
    rank: z.number().int().min(0).max(10_000).default(100),
    reportsTo: id.nullable().optional(),
    requiredDocuments: list(10, 80).default([]),
    certificateEligible: z.boolean().default(true),
    isActive: z.boolean().default(true),
  })
  .strict();

export const teamRulesSchema = z
  .object({
    volunteerExempt: z.boolean(),
    volunteerMayHoldPaid: z.boolean(),
    exemptPlans: z.array(z.string().trim().min(1).max(60)).max(20),
    bodyTypes: list(60, 40).min(1),
  })
  .strict();

const choice = { bodyId: id, designationId: id, planId: id.nullable().optional() };

export const quoteSchema = z.object(choice).strict();

export const applySchema = z
  .object({
    ...choice,
    bio: text(1000),
    tags: list(10, 40).default([]),
    note: text(1000),
    documents: z.array(z.object({ label: z.string().trim().min(1).max(80), url: z.string().trim().min(1).max(1000) }).strict()).max(10).default([]),
    referralCode: z.string().trim().max(20).optional(),
    consent: z.literal(true, { errorMap: () => ({ message: "Please agree to your name, photo, designation and place being shown in the team directory." }) }),
  })
  .strict();

export const decideSchema = z
  .object({
    status: z.enum(["approved", "rejected", "ended"]).optional(),
    adminNote: z.string().trim().max(1000).optional(),
    isPublic: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, "Nothing to change.");

export const complimentarySchema = z.object({ reason: z.string().trim().min(5, "Give a reason (kept on the record).").max(500) }).strict();

const payment = {
  amount: z.number().int().min(1, "Enter the amount received.").max(100_000_000),
  method: z.enum(PAYMENT_METHODS),
  reference: text(120),
  proofUrl: text(1000),
  note: text(1000),
  receivedAt: z.string().datetime({ offset: true }).optional(),
};

export const paymentSchema = z.object({ userId: id, appointmentId: id.optional(), changeRequestId: id.optional(), ...payment }).strict();

export const registerSchema = z
  .object({
    userId: id.optional(),
    person: z
      .object({
        fullName: z.string().trim().min(2, "Enter the full name.").max(120),
        email: z.string().trim().toLowerCase().email("Enter a valid email address."),
        mobile: z.string().trim().regex(/^[6-9]\d{9}$/, "Enter a valid 10-digit mobile number."),
        location: z.string().trim().max(255).optional(),
      })
      .strict()
      .optional(),
    photoUrl: z.string().trim().max(1000).optional(),
    ...choice,
    bio: text(1000),
    tags: list(10, 40).default([]),
    adminNote: z.string().trim().max(1000).optional(),
    payment: z.object(payment).strict().optional(),
    complimentaryReason: z.string().trim().min(5, "Give a reason for the complimentary registration.").max(500).optional(),
    approve: z.boolean().default(true),
    isPublic: z.boolean().default(true),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!v.userId === !v.person) ctx.addIssue({ code: "custom", path: ["userId"], message: "Choose an existing person, or enter a new one." });
    if (v.payment && v.complimentaryReason) ctx.addIssue({ code: "custom", path: ["complimentaryReason"], message: "A registration is either paid or complimentary, not both." });
  });

/** A designation change: asked for by the person, or offered by the team. The same body unless another is chosen. */
export const changeSchema = z
  .object({
    toDesignationId: id,
    toBodyId: id.optional(),
    toPlanId: id.nullable().optional(),
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();

export const reasonSchema = z.object({ reason: z.string().trim().min(5, "Give a reason (kept on the record).").max(500) }).strict();
export const optionalReasonSchema = z.object({ reason: z.string().trim().max(500).optional() }).strict();

export const refundSchema = z
  .object({ amount: z.number().int().min(1, "Enter the amount to refund.").max(100_000_000), reason: z.string().trim().min(5, "Give a reason.").max(500) })
  .strict();

export const discountSchema = z
  .object({ amount: z.number().int().min(0).max(100_000_000), reason: z.string().trim().min(5, "Give a reason.").max(500) })
  .strict();

export const payStartSchema = z
  .object({ appointmentId: id.optional(), changeId: id.optional() })
  .strict()
  .refine((v) => Boolean(v.appointmentId) !== Boolean(v.changeId), "Say what is being paid for.");

export const payVerifySchema = z
  .object({ orderId: z.string().trim().min(1).max(100), paymentId: z.string().trim().min(1).max(100), signature: z.string().trim().min(1).max(200) })
  .strict();
