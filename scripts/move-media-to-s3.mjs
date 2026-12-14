#!/usr/bin/env node
/**
 * Moves the uploaded files from Cloudinary to the AWS bucket, folder by folder, and then points the database at them.
 * Cloudinary itself is only read, never changed, so every old link keeps working until (and after) the switch.
 *
 *   node scripts/move-media-to-s3.mjs copy --dry-run   lists what would be copied; writes nothing
 *   node scripts/move-media-to-s3.mjs copy             copies every file (again-safe: a file already there is skipped)
 *   node scripts/move-media-to-s3.mjs links            shows every database link that would change; writes nothing
 *   node scripts/move-media-to-s3.mjs links --apply    changes them, in one transaction, after checking every new address opens
 *
 * Settings come from .env: CLOUDINARY_*, MEDIA_S3_BUCKET, MEDIA_S3_REGION, MEDIA_PUBLIC_URL, DATABASE_URL.
 * On the AWS server no AWS keys are needed (the server's role is used).
 *
 * Where things go: Cloudinary "ssj/avatars/abc" (png) -> bucket "uploads/ssj/avatars/abc.png"
 *                  -> https://<MEDIA_PUBLIC_URL>/uploads/ssj/avatars/abc.png
 * Every picture also gets a copy with the plain border cut away ("abc.trim.png"), which the website's small ads use.
 * Cloudinary's own demo files ("samples/..." and the starter "sample" pictures) are left out.
 */
import "dotenv/config";
import { v2 as cloudinary } from "cloudinary";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import pg from "pg";
import { env } from "../src/config/env.js";
import { awsS3 } from "../src/services/media.service.js";

const [mode, ...flags] = process.argv.slice(2);
const dryRun = flags.includes("--dry-run");
const apply = flags.includes("--apply");
if (!["copy", "links"].includes(mode)) {
  console.log("Use: copy [--dry-run] | links [--apply]   (see the top of this file)");
  process.exit(1);
}

const { bucket, publicUrl } = env.media.aws;
if (!bucket || !publicUrl) {
  console.error("Set MEDIA_S3_BUCKET and MEDIA_PUBLIC_URL in .env first.");
  process.exit(1);
}
cloudinary.config({ cloud_name: env.cloudinary.cloudName, api_key: env.cloudinary.apiKey, api_secret: env.cloudinary.apiSecret });
const cloudName = env.cloudinary.cloudName;

/** Cloudinary's own demo files, made with every new account. */
const isDemo = (id) => /^samples(\/|$)/.test(id) || /^(sample|main-sample|cld-sample(-\d+)?)$/.test(id);
/** Pictures (not PDFs or videos): each also gets a copy with its plain border cut away, for the small ads. */
const isPicture = (r) => r.resource_type === "image";

/** Where one Cloudinary file goes in the bucket. Raw files (PDF, Word) already carry their extension in the id. */
const keyOf = (r) => `uploads/${r.public_id}${r.resource_type === "raw" || !r.format ? "" : `.${r.format}`}`;
const trimKeyOf = (r) => keyOf(r).replace(/(\.[a-z0-9]+)$/i, ".trim$1");
const urlOf = (key) => `${publicUrl}/${key}`;

/** Every file in the Cloudinary account except the demo ones. */
async function listCloudinary() {
  const all = [];
  for (const type of ["image", "raw", "video"]) {
    let cursor;
    do {
      const page = await cloudinary.api.resources({ resource_type: type, type: "upload", max_results: 500, next_cursor: cursor });
      all.push(...page.resources);
      cursor = page.next_cursor;
    } while (cursor);
  }
  return { files: all.filter((r) => !isDemo(r.public_id)), demo: all.filter((r) => isDemo(r.public_id)) };
}

async function sizeInBucket(key) {
  try {
    return (await awsS3().send(new HeadObjectCommand({ Bucket: bucket, Key: key }))).ContentLength ?? 0;
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404 || error?.$metadata?.httpStatusCode === 403 || error?.name === "NotFound") return null;
    throw error;
  }
}

async function put(key, sourceUrl) {
  const res = await fetch(sourceUrl);
  if (!res.ok) throw new Error(`Cloudinary answered ${res.status} for ${sourceUrl}`);
  const body = Buffer.from(await res.arrayBuffer());
  await awsS3().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: res.headers.get("content-type") ?? "application/octet-stream",
      CacheControl: "public, max-age=31536000, immutable",
    }),
  );
  return body.length;
}

/** True when the file opens at its new public address (CloudFront). */
async function opens(url) {
  try {
    const res = await fetch(url, { method: "HEAD" });
    return res.ok;
  } catch {
    return false;
  }
}

async function copy() {
  const { files, demo } = await listCloudinary();
  console.log(`Cloudinary: ${files.length} files to copy, ${demo.length} demo files left out.`);
  const folders = new Map();
  for (const r of files) {
    const folder = r.public_id.split("/").slice(0, -1).join("/") || "(top level)";
    folders.set(folder, (folders.get(folder) ?? 0) + 1);
  }
  for (const [folder, n] of [...folders].sort()) console.log(`  ${folder}: ${n}`);
  if (dryRun) {
    for (const r of files) console.log(`  would copy ${r.secure_url}\n          -> ${urlOf(keyOf(r))}`);
    console.log("Dry run: nothing was copied.");
    return;
  }

  let copied = 0, skipped = 0;
  const failed = [], notOpening = [];
  for (const r of files) {
    const key = keyOf(r);
    try {
      const there = await sizeInBucket(key);
      if (there !== null && there === r.bytes) skipped += 1;
      else {
        await put(key, r.secure_url);
        copied += 1;
      }
      // the small ads show the picture with its plain border cut away; Cloudinary made that from the address
      if (isPicture(r) && (await sizeInBucket(trimKeyOf(r))) === null) {
        await put(trimKeyOf(r), r.secure_url.replace("/image/upload/", "/image/upload/e_trim:12/"));
      }
      if (!(await opens(urlOf(key)))) notOpening.push(urlOf(key));
    } catch (error) {
      failed.push(`${r.public_id}: ${error.message}`);
    }
  }
  console.log(`Copied ${copied}, already there ${skipped}, failed ${failed.length}.`);
  for (const f of failed) console.log(`  FAILED ${f}`);
  if (notOpening.length) {
    console.log(`${notOpening.length} copied files do not open at ${publicUrl} yet (is CloudFront / the DNS record ready?):`);
    for (const u of notOpening.slice(0, 10)) console.log(`  ${u}`);
  }
  if (failed.length) process.exitCode = 1;
}

/**
 * The Cloudinary file a link points at: https://res.cloudinary.com/<cloud>/<image|raw|video>/upload/[changes/][v123/]<id>[.ext]
 * Returns "<type>/<id>" or null when it is not one of this account's links.
 */
function cloudinaryIdOf(link) {
  const m = /^https?:\/\/res\.cloudinary\.com\/([^/]+)\/(image|raw|video)\/upload\/(.+)$/.exec(link);
  if (!m || m[1] !== cloudName) return null;
  const [, , type, rest] = m;
  let parts = rest.split("?")[0].split("/");
  const version = parts.findIndex((p) => /^v\d+$/.test(p));
  if (version >= 0) parts = parts.slice(version + 1);
  else while (parts.length > 1 && /^[a-z]{1,3}_[^/]*$/.test(parts[0])) parts.shift(); // picture changes such as c_fill,w_200
  let id = decodeURIComponent(parts.join("/"));
  if (type !== "raw") id = id.replace(/\.[a-z0-9]+$/i, "");
  return `${type}/${id}`;
}

async function links() {
  const { files } = await listCloudinary();
  const target = new Map(files.map((r) => [`${r.resource_type}/${r.public_id}`, urlOf(keyOf(r))]));

  const db = new pg.Client({ connectionString: env.databaseUrl });
  await db.connect();
  const { rows: [{ name }] } = await db.query("SELECT current_database() AS name");
  console.log(`Database: ${name}${apply ? "  (CHANGING)" : "  (read only)"}`);
  await db.query(apply ? "BEGIN" : "BEGIN READ ONLY");
  try {
    const { rows: columns } = await db.query(`
      SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
        AND format_type(a.atttypid, a.atttypmod) ~ '^(text|character varying|json|jsonb)'`);

    const changes = []; // { tbl, col, type, from, to }
    const unknown = new Set();
    for (const { tbl, col, type } of columns) {
      const { rows } = await db.query(
        `SELECT DISTINCT (regexp_matches("${col}"::text, 'https?://res\\.cloudinary\\.com/[^\\s"''<>)\\\\]+', 'g'))[1] AS link
         FROM "${tbl}" WHERE "${col}"::text LIKE '%res.cloudinary.com%'`,
      );
      for (const { link } of rows) {
        const id = cloudinaryIdOf(link);
        const to = id && target.get(id);
        if (to) changes.push({ tbl, col, type, from: link, to });
        else unknown.add(`${tbl}.${col}: ${link}`);
      }
    }

    const byColumn = new Map();
    for (const c of changes) byColumn.set(`${c.tbl}.${c.col}`, (byColumn.get(`${c.tbl}.${c.col}`) ?? 0) + 1);
    console.log(`${changes.length} different links to change:`);
    for (const [col, n] of byColumn) console.log(`  ${col}: ${n}`);
    if (unknown.size) {
      console.log(`${unknown.size} Cloudinary links have no file to move to (left as they are; they keep working while Cloudinary stays):`);
      for (const u of unknown) console.log(`  ${u}`);
    }
    if (!apply) {
      for (const c of changes) console.log(`  ${c.tbl}.${c.col}\n    ${c.from}\n -> ${c.to}`);
      console.log("Read only: nothing was changed. Run again with --apply to change them.");
      await db.query("ROLLBACK");
      return;
    }

    // every new address must open before a single link is changed
    const missing = [];
    for (const to of new Set(changes.map((c) => c.to))) if (!(await opens(to))) missing.push(to);
    if (missing.length) {
      console.log(`Stopped: ${missing.length} new addresses do not open yet; nothing was changed. Run "copy" first.`);
      for (const m of missing.slice(0, 10)) console.log(`  ${m}`);
      await db.query("ROLLBACK");
      process.exitCode = 1;
      return;
    }

    let rowsChanged = 0;
    for (const { tbl, col, type, from, to } of changes) {
      const res = await db.query(`UPDATE "${tbl}" SET "${col}" = replace("${col}"::text, $1, $2)::${type} WHERE strpos("${col}"::text, $1) > 0`, [from, to]);
      rowsChanged += res.rowCount;
    }
    await db.query("COMMIT");
    console.log(`Done: ${rowsChanged} row changes saved.`);
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

await (mode === "copy" ? copy() : links());
