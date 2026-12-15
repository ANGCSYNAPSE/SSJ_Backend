import { test } from "node:test";
import assert from "node:assert/strict";
import { S3Client } from "@aws-sdk/client-s3";
import { env } from "../../src/config/env.js";
import { storeFile } from "../../src/services/media.service.js";

test("MEDIA_STORE=s3 puts the file under uploads/ in the AWS bucket and saves the CloudFront address", async (t) => {
  const before = { ...env.media, aws: { ...env.media.aws } };
  t.after(() => Object.assign(env.media, before));
  Object.assign(env.media, { store: "s3", aws: { ...env.media.aws, bucket: "test-bucket", region: "ap-south-1", publicUrl: "https://media.example.org" } });

  const sent = [];
  const original = S3Client.prototype.send;
  S3Client.prototype.send = async function (command) {
    sent.push({ input: command.input, endpoint: await this.config.endpoint() });
    return {};
  };
  t.after(() => {
    S3Client.prototype.send = original;
  });

  const result = await storeFile(Buffer.from("x"), { folder: "ssj/avatars", mimeType: "image/png" });

  assert.equal(sent.length, 1);
  const { input, endpoint } = sent[0];
  assert.equal(input.Bucket, "test-bucket");
  assert.match(input.Key, /^uploads\/ssj\/avatars\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.png$/);
  assert.equal(input.ContentType, "image/png");
  assert.match(input.CacheControl, /immutable/);
  // never Neon's endpoint, whatever AWS_ENDPOINT_URL_S3 says
  assert.equal(endpoint.hostname, "s3.ap-south-1.amazonaws.com");
  assert.equal(result.url, `https://media.example.org/${input.Key}`);
  assert.equal(result.publicId, input.Key);
});

test("MEDIA_STORE=s3 without a bucket or address refuses instead of losing the file", async (t) => {
  const before = { ...env.media, aws: { ...env.media.aws } };
  t.after(() => Object.assign(env.media, before));
  Object.assign(env.media, { store: "s3", aws: { ...env.media.aws, bucket: "", publicUrl: "" } });
  await assert.rejects(storeFile(Buffer.from("x"), { mimeType: "image/png" }), /MEDIA_S3_BUCKET/);
});

test("uploads are sorted into a known folder; anything else goes to ssj/other", async () => {
  const { uploadFolder, UPLOAD_FOLDERS } = await import("../../src/services/media.service.js");
  for (const name of UPLOAD_FOLDERS) assert.equal(uploadFolder(name), `ssj/${name}`);
  assert.equal(uploadFolder("Events"), "ssj/events");
  assert.equal(uploadFolder(undefined), "ssj/other");
  assert.equal(uploadFolder(""), "ssj/other");
  assert.equal(uploadFolder("../secrets"), "ssj/other");
  assert.equal(uploadFolder("site"), "ssj/other");
});
