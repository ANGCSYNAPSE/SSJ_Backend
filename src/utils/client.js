/**
 * Where a request came from: the visitor's address and, when the website's host tells us, their city, state and country.
 *
 * The website forwards each visitor's call through Vercel, so the address the API sees is Vercel's. Vercel puts the
 * visitor's own address first in X-Forwarded-For (nginx adds the next hop after it) and their place in its x-vercel-ip-*
 * headers. A call made straight to the API shows its own address there instead. Good enough for what it is used for
 * (telling likes and enquiries apart), not for anything that must be proven.
 */
const header = (req, name) => {
  const value = req.headers?.[name];
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
};

const decoded = (value, max = 80) => {
  if (!value) return null;
  try {
    return decodeURIComponent(value).trim().slice(0, max) || null;
  } catch {
    return value.trim().slice(0, max) || null;
  }
};

export function clientOf(req) {
  const forwarded = header(req, "x-forwarded-for")?.split(",")[0]?.trim();
  const ip = (forwarded || header(req, "x-real-ip") || req.ip || "").slice(0, 64) || null;
  return {
    ip,
    city: decoded(header(req, "x-vercel-ip-city")),
    region: decoded(header(req, "x-vercel-ip-country-region"), 20),
    country: decoded(header(req, "x-vercel-ip-country") ?? header(req, "cf-ipcountry"), 8),
  };
}
