import { z } from "zod";

const id = z.string().uuid();
const langCode = z.string().trim().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/, "A language code such as en, hi or mr.");
/** A link to an uploaded file (or a path on this server). */
const fileUrl = z.string().trim().max(1000).regex(/^(https:\/\/|\/)/, "Upload the file first.");
/** Something written in several languages: {"en": "...", "hi": "..."}. */
const inLanguages = (max) => z.record(langCode, z.string().trim().max(max));
const DESIGNS = ["shyam", "royal", "sapphire", "emerald", "golden", "temple"];

const words = z
  .object({
    title: z.string().trim().max(80),
    subtitle: z.string().trim().max(120).default(""),
    presented: z.string().trim().max(160).default(""),
    body: z.string().trim().max(700).default(""),
  })
  .strict();

const signatory = z
  .object({
    name: inLanguages(80),
    title: inLanguages(120),
    signatureUrl: fileUrl.nullable().optional().transform((v) => v || null),
  })
  .strict()
  .refine((s) => Boolean(s.name.en?.trim()), "Give each signatory's name in English.");

const templateFields = z.object({
    name: z.string().trim().min(2, "Name the template.").max(120),
    design: z.enum(DESIGNS).default("shyam"),
    backgroundUrl: fileUrl.nullable().optional().transform((v) => v || null),
    logoUrl: fileUrl.nullable().optional().transform((v) => v || null),
    showLogo: z.boolean().default(true),
    showSeal: z.boolean().default(true),
    showQr: z.boolean().default(true),
    signatories: z.array(signatory).max(3, "At most three signatories fit.").default([]),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().default(true),
});

export const templateSchema = templateFields.strict();
export const updateTemplateSchema = templateFields.partial().strict();

const typeFields = {
  names: inLanguages(120).refine((n) => Boolean(n.en?.trim()), "Give the name in English."),
  category: z.enum(["membership", "volunteer", "seva", "referral", "event", "team", "special"]),
  rule: z.enum(["manual", "membership", "volunteer", "referrals", "event", "team", "seva"]),
  ruleValue: z.number().int().min(1).max(100_000).nullable(),
  texts: z.record(langCode, words).refine((t) => Boolean(t.en?.title), "Give the English words at least."),
  templateId: id.nullable(),
  requiresApproval: z.boolean(),
  isActive: z.boolean(),
  sortOrder: z.number().int().min(0).max(100_000),
  description: z.string().trim().max(500).nullable(),
};

export const typeSchema = z
  .object(typeFields)
  .partial({ rule: true, ruleValue: true, templateId: true, requiresApproval: true, isActive: true, sortOrder: true, description: true })
  .strict();
export const updateTypeSchema = z.object(typeFields).partial().strict();

export const languagesSchema = z
  .object({
    languages: z
      .array(z.object({ code: langCode, name: z.string().trim().min(1).max(40) }).strict())
      .min(1)
      .max(20)
      .refine((list) => new Set(list.map((l) => l.code)).size === list.length, "Each language once."),
  })
  .strict();

export const issueSchema = z
  .object({
    typeId: id,
    userIds: z.array(id).min(1, "Choose at least one person.").max(5000),
    /** What it is for (needed for types the team gives by hand), and the same in other languages. */
    title: z.string().trim().max(255).optional(),
    titles: inLanguages(255).optional(),
    note: z.string().trim().max(500).optional(),
    date: z.string().date().optional(),
    templateId: id.optional(),
    lang: langCode.optional(),
    eventId: id.optional(),
    /** Issue even to those who do not meet the type's rule: the reason is kept in the audit log. */
    override: z.string().trim().min(5, "Say why (at least a few words).").max(300).optional(),
  })
  .strict();

export const idsSchema = z.object({ ids: z.array(id).min(1).max(5000) }).strict();
export const reasonSchema = z.object({ reason: z.string().trim().min(3, "Give a reason.").max(500) }).strict();

export const reissueSchema = z
  .object({
    reason: z.string().trim().min(3, "Give a reason.").max(500),
    templateId: id.optional(),
    lang: langCode.optional(),
    title: z.string().trim().min(1).max(255).optional(),
    titles: inLanguages(255).optional(),
  })
  .strict();

export const listQuerySchema = z
  .object({
    status: z.enum(["issued", "pending", "rejected", "revoked", "replaced", "ended"]).optional(),
    typeId: id.optional(),
    q: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const namesSchema = z.object({ names: z.record(langCode, z.string().trim().max(150)) }).strict();
