import { Router } from "express";
import { z } from "zod";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { validate, validateQuery } from "../middleware/validate.js";
import {
  approve,
  certificatesOf,
  deleteTemplate,
  deleteType,
  eligiblePeople,
  issue,
  listCertificates,
  readNames,
  reissue,
  reject,
  revoke,
  saveLanguages,
  saveNames,
  saveTemplate,
  saveType,
  setupFor,
  verifyCertificate,
} from "../services/certificates.service.js";
import {
  idsSchema,
  issueSchema,
  languagesSchema,
  listQuerySchema,
  namesSchema,
  reasonSchema,
  reissueSchema,
  templateSchema,
  typeSchema,
  updateTemplateSchema,
  updateTypeSchema,
} from "../validators/certificates.validator.js";

/**
 * @openapi
 * /api/v1/certificates/verify/{number}:
 *   get:
 *     tags: [Certificates]
 *     summary: Check a certificate number, and everything needed to draw it (whose it is, what for, whether it stands, its words and look)
 * /api/v1/me/certificates:
 *   get:
 *     tags: [Certificates]
 *     summary: My certificates (all kinds)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/me/certificates/names:
 *   get:
 *     tags: [Certificates]
 *     summary: How my name is written in other languages on certificates
 *     security: [{ bearerAuth: [] }]
 *   put:
 *     tags: [Certificates]
 *     summary: Save how my name is written in other languages (an empty one is removed)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates/setup:
 *   get:
 *     tags: [Certificates]
 *     summary: Types, templates, languages and designs (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates:
 *   get:
 *     tags: [Certificates]
 *     summary: Issued, pending and past certificates, searchable (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates/issue:
 *   post:
 *     tags: [Certificates]
 *     summary: Issue a type to one or many people (only those who meet its rule, unless a reason is given) (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates/eligible/{typeId}:
 *   get:
 *     tags: [Certificates]
 *     summary: Who a rule-made type is due to and does not hold yet (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates/approve:
 *   post:
 *     tags: [Certificates]
 *     summary: Approve certificates waiting for approval (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates/{id}/reject:
 *   post:
 *     tags: [Certificates]
 *     summary: Turn down a certificate waiting for approval (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates/{id}/revoke:
 *   post:
 *     tags: [Certificates]
 *     summary: Revoke a certificate, with a reason kept in the audit log (admin)
 *     security: [{ bearerAuth: [] }]
 * /api/v1/admin/certificates/{id}/reissue:
 *   post:
 *     tags: [Certificates]
 *     summary: Replace a certificate with a new number, optionally in another template, language or wording (admin)
 *     security: [{ bearerAuth: [] }]
 */

const uuid = z.string().uuid();
const needId = (value, what = "Not found.") => {
  if (!uuid.safeParse(value).success) throw ApiError.notFound(what);
  return value;
};

/* ───────── Public ───────── */

export const certificatesRouter = Router();

certificatesRouter.get(
  "/verify/:number",
  asyncHandler(async (req, res) => {
    if (!/^[A-Za-z0-9-]{6,24}$/.test(req.params.number)) throw ApiError.notFound("No certificate has this number.");
    sendSuccess(res, { data: await verifyCertificate(req.params.number) });
  }),
);

/* ───────── The person's own ───────── */

export const myCertificatesRouter = Router();
myCertificatesRouter.use(requireAuth);

myCertificatesRouter.get(
  "/",
  asyncHandler(async (req, res) => sendSuccess(res, { data: await certificatesOf(req.user.id) })),
);
myCertificatesRouter.get(
  "/names",
  asyncHandler(async (req, res) => sendSuccess(res, { data: await readNames(req.user.id) })),
);
myCertificatesRouter.put(
  "/names",
  validate(namesSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Saved.", data: await saveNames(req.user.id, req.validated.names, req.user.id) })),
);

/* ───────── Admin (mounted under /admin/certificates, behind the admin guard) ───────── */

export const adminCertificatesRouter = Router();

adminCertificatesRouter.get(
  "/setup",
  asyncHandler(async (_req, res) => sendSuccess(res, { data: await setupFor() })),
);
adminCertificatesRouter.get(
  "/",
  validateQuery(listQuerySchema),
  asyncHandler(async (req, res) => sendSuccess(res, { data: await listCertificates(req.validatedQuery) })),
);

adminCertificatesRouter.post(
  "/types",
  validate(typeSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { status: 201, message: "Certificate type added.", data: await saveType(null, req.validated, req.user.id) })),
);
adminCertificatesRouter.patch(
  "/types/:id",
  validate(updateTypeSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Saved.", data: await saveType(needId(req.params.id), req.validated, req.user.id) })),
);
adminCertificatesRouter.delete(
  "/types/:id",
  asyncHandler(async (req, res) => {
    const result = await deleteType(needId(req.params.id), req.user.id);
    sendSuccess(res, { message: result.message, data: result });
  }),
);

adminCertificatesRouter.post(
  "/templates",
  validate(templateSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { status: 201, message: "Template added.", data: await saveTemplate(null, req.validated, req.user.id) })),
);
adminCertificatesRouter.patch(
  "/templates/:id",
  validate(updateTemplateSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Saved.", data: await saveTemplate(needId(req.params.id), req.validated, req.user.id) })),
);
adminCertificatesRouter.delete(
  "/templates/:id",
  asyncHandler(async (req, res) => {
    const result = await deleteTemplate(needId(req.params.id), req.user.id);
    sendSuccess(res, { message: result.message, data: result });
  }),
);

adminCertificatesRouter.put(
  "/languages",
  validate(languagesSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Languages saved.", data: await saveLanguages(req.validated.languages, req.user.id) })),
);

adminCertificatesRouter.get(
  "/eligible/:typeId",
  asyncHandler(async (req, res) => sendSuccess(res, { data: await eligiblePeople(needId(req.params.typeId)) })),
);
adminCertificatesRouter.post(
  "/issue",
  validate(issueSchema),
  asyncHandler(async (req, res) => {
    const result = await issue(req.validated, req.user.id);
    const message = result.issued
      ? `${result.issued} certificate${result.issued === 1 ? "" : "s"} issued${result.skipped.length ? `; ${result.skipped.length} skipped` : ""}.`
      : "No certificates issued.";
    sendSuccess(res, { message, data: result });
  }),
);
adminCertificatesRouter.post(
  "/approve",
  validate(idsSchema),
  asyncHandler(async (req, res) => {
    const result = await approve(req.validated.ids, req.user.id);
    sendSuccess(res, { message: `${result.approved} approved and issued.`, data: result });
  }),
);
adminCertificatesRouter.post(
  "/:id/reject",
  validate(reasonSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Turned down.", data: await reject(needId(req.params.id), req.validated.reason, req.user.id) })),
);
adminCertificatesRouter.post(
  "/:id/revoke",
  validate(reasonSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Certificate revoked.", data: await revoke(needId(req.params.id), req.validated.reason, req.user.id) })),
);
adminCertificatesRouter.post(
  "/:id/reissue",
  validate(reissueSchema),
  asyncHandler(async (req, res) => {
    const made = await reissue(needId(req.params.id), req.validated, req.user.id);
    sendSuccess(res, { message: `Reissued as ${made.number}.`, data: made });
  }),
);
adminCertificatesRouter.get(
  "/people/:userId/names",
  asyncHandler(async (req, res) => sendSuccess(res, { data: await readNames(needId(req.params.userId)) })),
);
adminCertificatesRouter.put(
  "/people/:userId/names",
  validate(namesSchema),
  asyncHandler(async (req, res) => sendSuccess(res, { message: "Saved.", data: await saveNames(needId(req.params.userId), req.validated.names, req.user.id) })),
);
