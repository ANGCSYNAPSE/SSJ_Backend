import { sql } from "../config/database.js";
import { isMissingSchema } from "../models/referral.model.js";

/**
 * The website's own settings, changed from the admin panel's Settings page: contact details, social media links, a notice
 * shown across the top of the website, and the live darshan channel. Kept as one JSON value in app_settings ("site").
 * Anything never saved falls back to DEFAULTS, which are the details the website has always shown.
 */
const KEY = "site";

export const DEFAULTS = {
  organisation: {
    name: "Shyam Jagat Foundation",
    tagline: "सहयोग, सेवा और समर्पण",
    contactEmail: "shyamjagatindia@gmail.com",
    phone: "+91 99900 53600",
    whatsapp: "+91 99900 53600",
    office: "Shyam Jagat Foundation Trust, Sector 3, Vidhyadhar Nagar, Jaipur, Rajasthan - 302039",
  },
  social: { facebook: "", instagram: "", youtube: "", twitter: "" },
  announcement: { enabled: false, text: "", link: "", tone: "info" },
  darshan: {
    liveUrl: "https://www.youtube.com/channel/UCT-3fEwrrxlwMrWgMvoqt-w/live",
    channelUrl: "https://www.youtube.com/@ShriShyamDarshan",
  },
  // The one design every member's certificate of appreciation is drawn in (they do not choose it). "shyam" = Shyam Classic, in saffron.
  certificate: { design: "shyam" },
};

/** The certificate designs the website can draw. */
export const CERTIFICATE_DESIGNS = ["shyam", "royal", "sapphire", "emerald", "golden", "temple"];

/** Fills in what was never saved, one section at a time, so a new setting has its default for an older saved value. */
function withDefaults(value) {
  const saved = value && typeof value === "object" ? value : {};
  return Object.fromEntries(Object.entries(DEFAULTS).map(([section, defaults]) => [section, { ...defaults, ...(saved[section] ?? {}) }]));
}

export async function readSiteSettings() {
  const [row] = await sql(`SELECT value, updated_at FROM app_settings WHERE key = $1`, [KEY]).catch((error) => {
    if (isMissingSchema(error)) return [];
    throw error;
  });
  return { ...withDefaults(row?.value), updatedAt: row?.updated_at ?? null };
}

/** Saves the sections given and keeps the others; returns the whole set. */
export async function saveSiteSettings(patch, adminId) {
  const current = await readSiteSettings();
  delete current.updatedAt;
  const next = withDefaults(Object.fromEntries(Object.entries(current).map(([section, values]) => [section, { ...values, ...(patch[section] ?? {}) }])));
  await sql(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [KEY, JSON.stringify(next), adminId],
  );
  await sql(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail) VALUES ($1, 'settings.update', 'settings', NULL, $2::jsonb)`, [
    adminId,
    JSON.stringify({ sections: Object.keys(patch) }),
  ]).catch(() => {});
  return readSiteSettings();
}

/** What the website may read: everything here is shown publicly anyway. */
export function publicView(settings) {
  const { organisation, social, announcement, darshan, certificate } = settings;
  return {
    organisation,
    social,
    announcement: announcement.enabled && announcement.text.trim() ? announcement : null,
    darshan,
    certificate: { design: CERTIFICATE_DESIGNS.includes(certificate?.design) ? certificate.design : DEFAULTS.certificate.design },
  };
}
