import { Router } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { validate } from "../middleware/validate.js";
import { publicView, readSiteSettings, saveSiteSettings } from "../services/siteSettings.service.js";
import { siteSettingsSchema } from "../validators/settings.validator.js";

/**
 * @openapi
 * /api/v1/settings:
 *   get:
 *     tags: [Settings]
 *     summary: The website's public settings (contact details, social links, notice, live darshan)
 *     responses:
 *       200: { description: Settings }
 * /api/v1/admin/settings:
 *   get:
 *     tags: [Settings]
 *     summary: All site settings (admin)
 *     security: [{ bearerAuth: [] }]
 *   patch:
 *     tags: [Settings]
 *     summary: Change one or more sections (admin with "settings.manage")
 *     security: [{ bearerAuth: [] }]
 */

/** Mounted at /api/v1/settings. Read by every page of the website, so it may be kept for a minute. */
export const settingsRouter = Router();

settingsRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    sendSuccess(res, { data: publicView(await readSiteSettings()) });
  }),
);

/** Mounted at /api/v1/admin/settings, behind the admin guard. */
export const adminSettingsRouter = Router();

adminSettingsRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    sendSuccess(res, { data: await readSiteSettings() });
  }),
);

adminSettingsRouter.patch(
  "/",
  validate(siteSettingsSchema),
  asyncHandler(async (req, res) => {
    sendSuccess(res, { message: "Saved. The website shows the change within a minute.", data: await saveSiteSettings(req.validated, req.user.id) });
  }),
);
