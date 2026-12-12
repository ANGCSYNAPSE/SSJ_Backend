import { ApiError } from "../utils/ApiError.js";
import { ROLES } from "../config/roles.js";
import { verifyAccessToken } from "../utils/tokens.js";
import { activeAccount, issuedTooEarly } from "./accountStatus.js";

/**
 * Requires a valid Bearer access token for an account that still exists and is not blocked; attaches
 * { id, role } to req.user. The role comes from the database, so a changed role applies at once.
 */
export async function requireAuth(req, _res, next) {
  const header = req.headers.authorization ?? "";
  const [scheme, token] = header.split(" ");

  if (scheme !== "Bearer" || !token) {
    return next(ApiError.unauthorized("Authentication required."));
  }

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    return next(ApiError.unauthorized("Session expired. Please sign in again."));
  }

  try {
    const account = await activeAccount(payload.sub);
    if (!account) return next(ApiError.unauthorized("This account is no longer active. Please sign in again."));
    if (issuedTooEarly(account, payload.iat)) return next(ApiError.unauthorized("You were signed out. Please sign in again."));
    req.user = { id: payload.sub, role: account.role };
    return next();
  } catch (error) {
    return next(error);
  }
}

/**
 * Attaches { id, role } to req.user when a valid Bearer token is present,
 * but never rejects the request — used on routes that serve a public subset
 * to anonymous callers and the full set to admins (see buildCrudRouter's
 * `publicRead`). Without this, req.user is never set on those routes, so an
 * admin's token is silently ignored and everyone gets the public view.
 */
export async function attachUserIfPresent(req, _res, next) {
  const header = req.headers.authorization ?? "";
  const [scheme, token] = header.split(" ");

  if (scheme === "Bearer" && token) {
    try {
      const payload = verifyAccessToken(token);
      const account = await activeAccount(payload.sub);
      if (account && !issuedTooEarly(account, payload.iat)) req.user = { id: payload.sub, role: account.role };
    } catch {
      // Invalid/expired token, or a deleted account, on an optional-auth route: fall through as anonymous.
    }
  }

  return next();
}

/** Gates a route to specific roles. Must run after requireAuth. */
export const requireRole =
  (...roles) =>
  (req, _res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return next(ApiError.forbidden());
    }
    return next();
  };

/** Spread onto a route (`...requireAdmin`) to require an authenticated admin. */
export const requireAdmin = [requireAuth, requireRole(ROLES.ADMIN)];
