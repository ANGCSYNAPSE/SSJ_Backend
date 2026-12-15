import { randomUUID } from "node:crypto";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { env } from "../config/env.js";
import { uploadBufferToCloudinary } from "./cloudinary.service.js";

/**
 * Where uploaded files live. MEDIA_STORE picks the store:
 *   "cloudinary" (default): as before; Cloudinary hosts the file and gives its own address.
 *   "s3":   the AWS bucket (MEDIA_S3_BUCKET), read through CloudFront at MEDIA_PUBLIC_URL. Files go under "uploads/", in the
 *           same folders as on Cloudinary ("uploads/ssj/avatars/2026/12/<id>.jpg"), and the saved address is the CloudFront one.
 *   "neon": the private "uploads" bucket of the Neon branch (Neon Object Storage, S3-compatible). The file is then
 *           served by this API at /api/v1/media/<key> (see routes/media.routes.js), so the bucket itself stays private.
 *
 * Addresses already saved in the database keep working whichever store is chosen, because each is a full address.
 */

const EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

/**
 * The folders an upload may be sorted into, by what the file is for. In the bucket they become
 * "uploads/ssj/<folder>/<year>/<month>/<id>.<ext>"; on Cloudinary "ssj/<folder>/...".
 */
export const UPLOAD_FOLDERS = Object.freeze([
  "avatars", // profile photos (website profile, signup, admin user form)
  "registrations", // files and photos sent with a registration
  "gallery", // photos and videos people share to the gallery
  "seva", // seva activity photos (website and admin)
  "team", // team member photos (admin)
  "ads", // ad creatives (admin)
  "blog", // blog cover pictures (admin)
  "events", // event covers and event gallery (admin)
  "certificates", // certificate templates (admin)
]);

/** The storage folder for a requested name; anything unknown or missing goes to "ssj/other". */
export function uploadFolder(requested) {
  const name = String(requested ?? "").trim().toLowerCase();
  return `ssj/${UPLOAD_FOLDERS.includes(name) ? name : "other"}`;
}

let client;
/** One S3 client per running copy of the API. Neon needs path-style addresses. */
function s3() {
  const { endpoint, region, accessKeyId, secretAccessKey } = env.media.s3;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error("Neon storage is not set up: NEON_S3_ENDPOINT, NEON_S3_ACCESS_KEY_ID and NEON_S3_SECRET_ACCESS_KEY are needed.");
  }
  client ??= new S3Client({ endpoint, region, credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true });
  return client;
}

let awsClient;
/** The AWS bucket's client. With no keys set, the AWS server's own role is used. */
export function awsS3() {
  const { bucket, region, publicUrl, accessKeyId, secretAccessKey } = env.media.aws;
  if (!bucket || !publicUrl) throw new Error("AWS storage is not set up: MEDIA_S3_BUCKET and MEDIA_PUBLIC_URL are needed.");
  awsClient ??= new S3Client({
    region,
    // a Neon AWS_ENDPOINT_URL_S3 left in the environment must not redirect these uploads
    endpoint: `https://s3.${region}.amazonaws.com`,
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
  });
  return awsClient;
}

/** A key that is never reused: a new upload never replaces an old file, so the long browser cache is always right. */
function keyFor(folder, mimeType) {
  const now = new Date();
  const month = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const ext = EXTENSIONS[mimeType] ?? "bin";
  const safeFolder = String(folder || "ssj").replace(/[^a-z0-9/_-]/gi, "").replace(/^\/+|\/+$/g, "") || "ssj";
  return `${safeFolder}/${month}/${randomUUID()}.${ext}`;
}

/** Keys this API hands out look like "ssj/avatars/2026/12/<uuid>.jpg"; nothing else is served. */
export const MEDIA_KEY = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.[a-z0-9]{2,5}$/i;

/**
 * Stores an uploaded file and returns where it can be read.
 * @returns {Promise<{ url: string, publicId: string }>}
 */
export async function storeFile(buffer, { folder = "ssj", mimeType } = {}) {
  if (env.media.store === "s3") {
    const key = `uploads/${keyFor(folder, mimeType)}`;
    await awsS3().send(
      new PutObjectCommand({
        Bucket: env.media.aws.bucket,
        Key: key,
        Body: buffer,
        ContentType: mimeType || "application/octet-stream",
        CacheControl: "public, max-age=31536000, immutable",
      }),
    );
    return { url: `${env.media.aws.publicUrl}/${key}`, publicId: key };
  }
  if (env.media.store !== "neon") {
    const result = await uploadBufferToCloudinary(buffer, { folder, mimeType });
    return { url: result.secure_url, publicId: result.public_id };
  }
  const key = keyFor(folder, mimeType);
  await s3().send(
    new PutObjectCommand({
      Bucket: env.media.bucket,
      Key: key,
      Body: buffer,
      ContentType: mimeType || "application/octet-stream",
      CacheControl: "public, max-age=31536000, immutable",
    }),
  );
  return { url: `${env.media.publicBase}/api/v1/media/${key}`, publicId: key };
}

/** Reads a stored file from the Neon bucket, or null when there is no such file. */
export async function readFile(key) {
  try {
    return await s3().send(new GetObjectCommand({ Bucket: env.media.bucket, Key: key }));
  } catch (error) {
    if (error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}
