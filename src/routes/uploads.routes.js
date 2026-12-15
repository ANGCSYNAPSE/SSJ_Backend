import { Router } from "express";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { sendSuccess } from "../utils/apiResponse.js";
import { requireAuth } from "../middleware/auth.js";
import { checkFile, upload } from "../middleware/upload.js";
import { storeFile, uploadFolder } from "../services/media.service.js";

/**
 * @openapi
 * /api/v1/uploads:
 *   post:
 *     tags: [Uploads]
 *     summary: Upload a file (any signed-in user)
 *     description: >
 *       Shared by every module that needs an image or document — registration
 *       attachments, team member photos, ad creatives, blog cover images,
 *       event images. Returns a `url` to store on the owning resource.
 *       Allowed types: jpeg, png, webp, gif, pdf, Word, mp4/webm video and mp3/wav/m4a audio.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file: { type: string, format: binary }
 *               folder:
 *                 type: string
 *                 description: What the file is for; it is kept in that folder. Unknown or missing goes to "other".
 *                 enum: [avatars, registrations, gallery, seva, team, ads, blog, events, certificates]
 *     responses:
 *       201:
 *         description: Uploaded
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 url: { type: string }
 *                 publicId: { type: string }
 *                 mimeType: { type: string }
 *                 size: { type: integer }
 *       400: { description: No file received, or unsupported type }
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
/**
 * One shared upload endpoint used by every module that needs an image or
 * document — registration attachments, team member photos, ad creatives,
 * blog cover images, event images. Returns a `url` to store on the owning
 * resource (e.g. Ad.imageUrl, TeamMember.photo).
 * Mounted at /api/v1/uploads.
 */
export const uploadsRouter = Router();

uploadsRouter.post(
  "/",
  requireAuth,
  upload.single("file"),
  checkFile(),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ApiError.badRequest("No file received (expected field name 'file')");
    // the folder may come as a form field or as ?folder=
    const folder = uploadFolder(req.body?.folder ?? req.query.folder);
    const result = await storeFile(req.file.buffer, { folder, mimeType: req.file.mimetype });
    sendSuccess(res, {
      status: 201,
      message: "Uploaded.",
      data: {
        url: result.url,
        publicId: result.publicId,
        mimeType: req.file.mimetype,
        size: req.file.size,
      },
    });
  }),
);
