import { Router } from "express";
import authRoutes from "./auth.routes.js";
import { volunteerMeRouter, adminVolunteersRouter, volunteersPublicRouter } from "./volunteers.routes.js";
import { roleRequestsMeRouter, adminRoleRequestsRouter } from "./roleRequests.routes.js";
import { cardMeRouter, publicCardRouter } from "./cards.routes.js";
import { adsRouter, adsPublicExtrasRouter, adsAdminExtrasRouter } from "./ads.routes.js";
import { blogCategoriesRouter, blogPostsRouter } from "./blog.routes.js";
import { communitiesRouter } from "./communities.routes.js";
import { adminContactRouter, contactRouter } from "./contact.routes.js";
import { dashboardRouter } from "./dashboard.routes.js";
import { donationContentRouter } from "./donationContent.routes.js";
import { adminDonationsRouter, donationsRouter } from "./donations.routes.js";
import { adminGalleryRouter, galleryRouter } from "./gallery.routes.js";
import { adminEventVolunteersRouter, eventVolunteersRouter, eventsRouter, myEventsRouter } from "./events.routes.js";
import { enforcePermissions } from "../middleware/permissions.js";
import { adminRolesRouter } from "./adminRoles.routes.js";
import { adminCertificatesRouter, certificatesRouter, myCertificatesRouter } from "./certificates.routes.js";
import { adminSevaActivitiesRouter, mySevaRouter, myOverviewRouter, sevaActivitiesRouter } from "./seva.routes.js";
import { initiativesRouter } from "./initiatives.routes.js";
import { meRouter } from "./me.routes.js";
import { mobileRouter } from "./mobile.routes.js";
import { googleRouter } from "./google.routes.js";
import { adminDocumentsRouter, memberDocumentsRouter } from "./documents.routes.js";
import { signupFlowRouter } from "./signupFlow.routes.js";
import { adminPaymentsRouter, paymentsRouter } from "./payments.routes.js";
import { adminNotificationsRouter, notificationsRouter } from "./notifications.routes.js";
import { adminActivityRouter } from "./activity.routes.js";
import { adminUpgradesRouter, meUpgradesRouter, upgradesPublicRouter } from "./upgrades.routes.js";
import { adminVerificationRouter } from "./verification.routes.js";
import { organisationsRouter } from "./organisations.routes.js";
import { productsRouter } from "./products.routes.js";
import { adminReferralsRouter, referralMeRouter, referralsRouter } from "./referrals.routes.js";
import { adminTeamsRouter, myTeamRouter, teamsRouter } from "./teams.routes.js";
import { adminRegistrationsRouter, registrationsRouter } from "./registrations.routes.js";
import { artistLikesRouter } from "./artistLikes.routes.js";
import { adminArtistEnquiriesRouter, artistEnquiriesRouter, myArtistEnquiriesRouter } from "./artistEnquiries.routes.js";
import { adminSettingsRouter, settingsRouter } from "./settings.routes.js";
import { adminRewardsRouter, walletMeRouter } from "./wallet.routes.js";
import { stateChaptersRouter } from "./stateChapters.routes.js";
import { teamMembersRouter } from "./teamMembers.routes.js";
import { adminTeamProfilesRouter, teamProfilesRouter } from "./teamProfiles.routes.js";
import { uploadsRouter } from "./uploads.routes.js";
import { adminUsersRouter } from "./users.routes.js";
import { requireAdmin } from "../middleware/auth.js";

const router = Router();

/**
 * @openapi
 * /api/v1/health:
 *   get:
 *     tags: [Health]
 *     summary: Liveness probe
 *     responses:
 *       200:
 *         description: Service is up
 */
router.get("/health", (_req, res) => {
  res.json({ success: true, message: "OK", data: { uptime: process.uptime() } });
});

/**
 * Everything under /api/v1/admin is for administrators only. The guard sits
 * here, once, so no admin route can be added to this router and forget it —
 * and it is easy to tell at a glance (and in logs) which endpoints are admin.
 */
const admin = Router();
admin.use(...requireAdmin);
// and what this admin's role allows (middleware/permissions.js); an admin without a role may do everything
admin.use(enforcePermissions);
admin.use("/roles", adminRolesRouter);

admin.use("/users", adminUsersRouter);
admin.use("/dashboard", dashboardRouter);
admin.use("/registrations", adminRegistrationsRouter);
admin.use("/notifications", adminNotificationsRouter);
admin.use("/activity", adminActivityRouter);
admin.use("/verification/role-requests", adminRoleRequestsRouter);
admin.use("/verification", adminVerificationRouter);
admin.use("/volunteers", adminVolunteersRouter);
admin.use("/referrals", adminReferralsRouter);
admin.use("/rewards", adminRewardsRouter);
admin.use("/upgrades", adminUpgradesRouter);
admin.use("/teams", adminTeamsRouter);
admin.use("/certificates", adminCertificatesRouter);
admin.use("/seva-activities", adminSevaActivitiesRouter);
admin.use("/payments", adminDocumentsRouter);
admin.use("/payments", adminPaymentsRouter);
admin.use("/contact", adminContactRouter);
admin.use("/artist-enquiries", adminArtistEnquiriesRouter);
admin.use("/donations", adminDonationsRouter);
admin.use("/gallery", adminGalleryRouter);
admin.use("/settings", adminSettingsRouter);
admin.use("/team-profiles", adminTeamProfilesRouter);
admin.use("/events/:eventId/volunteers", adminEventVolunteersRouter);

/**
 * Content resources built from the shared CRUD router: the public site reads
 * them at /<resource> (published items only), and admins create, edit, delete
 * and see unpublished items at /admin/<resource>.
 */
const content = {
  "/ads": adsRouter,
  "/blog-posts": blogPostsRouter,
  "/blog-categories": blogCategoriesRouter,
  "/communities": communitiesRouter,
  "/donation-content": donationContentRouter,
  "/events": eventsRouter,
  "/initiatives": initiativesRouter,
  "/organisations": organisationsRouter,
  "/products": productsRouter,
  "/state-chapters": stateChaptersRouter,
  "/team-members": teamMembersRouter,
};
// Before the content loop: "/ads/rotation" must not be read as an ad id.
router.use("/ads", adsPublicExtrasRouter);
admin.use("/ads", adsAdminExtrasRouter);
for (const [path, crud] of Object.entries(content)) {
  router.use(path, crud.reads);
  admin.use(path, crud);
}

router.use("/admin", admin);

router.use("/auth/signup", signupFlowRouter);
router.use("/auth/google", googleRouter);
router.use("/auth", authRoutes);
router.use("/artist-likes", artistLikesRouter);
router.use("/artist-enquiries", artistEnquiriesRouter);
router.use("/me/artist-enquiries", myArtistEnquiriesRouter);
router.use("/contact", contactRouter);
router.use("/donations", donationsRouter);
router.use("/gallery", galleryRouter);
router.use("/events/:eventId/volunteers", eventVolunteersRouter);
router.use("/me/mobile", mobileRouter);
router.use("/me/volunteer", volunteerMeRouter);
router.use("/me/role-requests", roleRequestsMeRouter);
router.use("/volunteers", volunteersPublicRouter);
router.use("/me/card", cardMeRouter);
router.use("/me/referrals", referralMeRouter);
router.use("/me/wallet", walletMeRouter);
router.use("/me/upgrades", meUpgradesRouter);
router.use("/upgrades", upgradesPublicRouter);
router.use("/me/events", myEventsRouter);
router.use("/me/certificates", myCertificatesRouter);
router.use("/me/team", myTeamRouter);
router.use("/me/seva", mySevaRouter);
router.use("/me", myOverviewRouter);
router.use("/seva-activities", sevaActivitiesRouter);
router.use("/teams", teamsRouter);
router.use("/certificates", certificatesRouter);
router.use("/referrals", referralsRouter);
router.use("/cards", publicCardRouter);
router.use("/me", meRouter);
router.use("/notifications", notificationsRouter);
router.use("/payments/documents", memberDocumentsRouter);
router.use("/payments", paymentsRouter);
router.use("/registrations", registrationsRouter);
router.use("/settings", settingsRouter);
router.use("/team-profiles", teamProfilesRouter);
router.use("/uploads", uploadsRouter);

export default router;
