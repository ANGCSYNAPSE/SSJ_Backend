import { z } from "zod";

const text = (max) => z.string().trim().max(max);
/** A web address, or empty to leave it out. */
const link = z
  .string()
  .trim()
  .max(300)
  .refine((v) => v === "" || /^https?:\/\/[^\s]+\.[^\s]+$/i.test(v), "Enter a full web address starting with https://, or leave it empty.");
const phone = text(20).refine((v) => v === "" || /^\+?[\d\s-]{8,18}$/.test(v), "Enter a phone number, e.g. +91 99900 53600.");

/** The admin's Settings page. Each section is optional: only what is sent is changed. */
export const siteSettingsSchema = z
  .object({
    organisation: z
      .object({
        name: text(80).min(2, "Enter the organisation's name."),
        tagline: text(120),
        contactEmail: z.string().trim().toLowerCase().email("Enter a valid email address."),
        phone,
        whatsapp: phone,
        office: text(300),
      })
      .strict()
      .optional(),
    social: z.object({ facebook: link, instagram: link, youtube: link, twitter: link }).strict().optional(),
    announcement: z
      .object({
        enabled: z.boolean(),
        text: text(200),
        link: z.string().trim().max(300).refine((v) => v === "" || v.startsWith("/") || /^https?:\/\//i.test(v), "Use a page of the website (starting with /) or a full web address."),
        tone: z.enum(["info", "festival", "alert"]),
      })
      .strict()
      .refine((a) => !a.enabled || a.text.length >= 3, { message: "Write the notice before switching it on.", path: ["text"] })
      .optional(),
    darshan: z
      .object({
        liveUrl: link.refine((v) => v === "" || /youtube\.com|youtu\.be/i.test(v), "Use a YouTube address."),
        channelUrl: link.refine((v) => v === "" || /youtube\.com|youtu\.be/i.test(v), "Use a YouTube address."),
      })
      .strict()
      .optional(),
    // the design of the members' certificate of appreciation (the website shows only this one)
    certificate: z.object({ design: z.enum(["shyam", "royal", "sapphire", "emerald", "golden", "temple"]) }).strict().optional(),
  })
  .strict();
