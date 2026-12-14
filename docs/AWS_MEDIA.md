# Moving all pictures to AWS (S3 + CloudFront)

Goal: every picture — the ones people upload (now on Cloudinary) and the website's own pictures (now in `SSJ/public`) —
lives in one S3 bucket, folder by folder, and is delivered fast in India through CloudFront. Nothing breaks on the way:
Cloudinary is **copied, not emptied**, so every old link keeps working until the database points at the new ones.

## What there is today (counted 2026-12-14)

| Where | What | Size |
|---|---|---|
| Cloudinary `ssj/` | 23 uploads (blog covers, gallery, signup photos …) | 26 MB |
| Cloudinary `ssj/ads`, `ssj/ads/group` | 26 ad pictures | 2 MB |
| Cloudinary `ssj/avatars` | 9 profile photos | 2 MB |
| Cloudinary top level | 7 files | 5 MB |
| Cloudinary `samples/` | Cloudinary's own demo files — **not copied** | — |
| Website `SSJ/public` | the site's own pictures: `images/`, `hero/`, `places/<state>/` … | 181 MB |

Database columns that hold Cloudinary links: `users.avatar_url`, `pending_signups.avatar_url`, `ads.image_url`,
`blog_posts.cover_image`, `deleted_users.data`. (Counted on dev; the copy script finds them again on live by itself.)

## Layout in the bucket

```
shyamjagat-media/
  uploads/ssj/...           everything from Cloudinary, same folders (ssj/avatars, ssj/ads, ssj/ads/group, ...)
                            and every new upload from now on
  site/images/...           the website's own pictures, same folders as SSJ/public
  site/hero/...
  site/places/<state>/...
```

Address of every file: `https://media.YOUR-DOMAIN/<path in the bucket>`.

---

## Part A — you, in the AWS console (about 30 minutes)

Sign in as your IAM user (not root). Replace `YOUR-DOMAIN` with your domain.

### A1. Create the bucket

1. Top search bar → type **S3** → open **S3**.
2. Top right region → **Asia Pacific (Mumbai) ap-south-1**.
3. **Create bucket**:
   - Bucket type: **General purpose**
   - Bucket name: `shyamjagat-media` (if it says taken, use `shyamjagat-media-2026`; tell me the final name)
   - Object Ownership: **ACLs disabled**
   - **Block all public access: keep it ticked** (CloudFront reads the files; nobody reads the bucket directly)
   - Bucket Versioning: **Enable** (a deleted or overwritten file can be brought back)
   - Default encryption: leave **SSE-S3**
   - **Create bucket**

### A2. Certificate for `media.YOUR-DOMAIN`

CloudFront only accepts certificates from the N. Virginia region.

1. Top right region → **US East (N. Virginia) us-east-1**.
2. Search bar → **Certificate Manager** → **Request** → **Request a public certificate** → Next.
3. Fully qualified domain name: `media.YOUR-DOMAIN` → Validation method **DNS validation** → **Request**.
4. Open the new certificate → under **Domains** copy the **CNAME name** and **CNAME value**.
5. At your domain's DNS provider add that CNAME record exactly.
6. Wait until the certificate status says **Issued** (usually 5–30 minutes).

### A3. CloudFront (the fast delivery network)

1. Search bar → **CloudFront** → **Create distribution**. If asked for a plan, choose **Pay as you go**.
2. **Origin domain**: pick `shyamjagat-media.s3.ap-south-1.amazonaws.com` from the list.
3. **Origin access**: **Origin access control settings (recommended)** → **Create new OAC** → keep defaults → Create.
4. **Viewer protocol policy**: **Redirect HTTP to HTTPS**. Allowed HTTP methods: **GET, HEAD**.
5. **Cache policy**: **CachingOptimized**.
6. **Web Application Firewall**: **Do not enable** (not needed for pictures; it costs extra).
7. **Price class**: **Use North America, Europe, Asia, Middle East, and Africa** (includes India).
8. **Alternate domain name (CNAME)**: **Add item** → `media.YOUR-DOMAIN`.
9. **Custom SSL certificate**: pick the certificate from A2.
10. **Create distribution**.
11. A yellow bar says the bucket policy must be updated → **Copy policy** → open the link to the bucket →
    **Permissions** → **Bucket policy** → **Edit** → paste → **Save changes**.
12. Back in CloudFront copy the **Distribution domain name** (looks like `d1abcxyz.cloudfront.net`).
13. At your DNS provider add: **CNAME** `media` → `d1abcxyz.cloudfront.net` (on Cloudflare: grey cloud, DNS only).

**Check:** S3 → bucket → **Upload** any small picture as `test.png` → after the DNS works, open
`https://media.YOUR-DOMAIN/test.png` in the browser: the picture shows. Then delete `test.png`.

### A4. Let the API server write to the bucket (no keys)

1. Search bar → **IAM** → **Policies** → **Create policy** → **JSON** tab → replace everything with
   (change the bucket name if yours differs):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:PutObject", "s3:GetObject"], "Resource": "arn:aws:s3:::shyamjagat-media/uploads/*" },
    { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::shyamjagat-media", "Condition": { "StringLike": { "s3:prefix": "uploads/*" } } }
  ]
}
```

   Next → name `ssj-media-upload` → **Create policy**.
2. **IAM → Roles → Create role** → Trusted entity **AWS service** → Use case **EC2** → Next →
   tick `ssj-media-upload` → Next → name `ssj-api-role` → **Create role**.
3. **EC2 → Instances** → tick `ssj-api` → **Actions → Security → Modify IAM role** → `ssj-api-role` → **Update IAM role**.

The API on that server can now upload into `uploads/` only. It can't delete anything, and nothing else can write there.

### A5. Tell me

- the bucket name, and that `https://media.YOUR-DOMAIN/...` works.

---

## Part B — me, in the code (while you do Part A)

1. **Backend:** a new storage choice `MEDIA_STORE=s3`. Uploads go to `uploads/ssj/<folder>/<year>/<month>/<id>.<ext>`
   and the saved address is `https://media.YOUR-DOMAIN/uploads/...`. Settings on the server:
   `MEDIA_STORE=s3`, `MEDIA_S3_BUCKET`, `MEDIA_S3_REGION=ap-south-1`, `MEDIA_PUBLIC_URL=https://media.YOUR-DOMAIN`.
   (Own names on purpose: the `AWS_*` names Neon writes into `.env` would otherwise send uploads to Neon.)
2. **Copy script** `scripts/move-media-to-s3.mjs`, run on the server:
   - copies every Cloudinary file except `samples/` into `uploads/` with the same folders; Cloudinary is left untouched;
   - checks each copy opens at `media.YOUR-DOMAIN`;
   - then rewrites the links in the database (all columns above, also inside JSON), in one transaction;
   - `--dry-run` first shows every change and changes nothing.
3. **Website pictures:** converted to WebP at the size the page shows (the 2–3 MB PNGs become ~150–300 KB) into a
   folder you drag into the bucket's `site/` folder (S3 → bucket → Upload → Add folder), and the website changed to load
   them from `media.YOUR-DOMAIN/site/...`. (Converting needs an image tool on the Mac; I will ask before installing it.)
4. Tests, and a run of everything against **dev** first.

## Part C — the switch, in this order (nothing breaks at any step)

1. Copy Cloudinary → S3 (old links still work: Cloudinary untouched).
2. Turn on `MEDIA_STORE=s3` on the server → `pm2 reload ssj-api` → new uploads go to S3. Upload a test profile photo.
3. Database links: `--dry-run` on dev → apply on dev → check the site on dev → **with your OK**, the same on live.
4. Website pictures: on the Mac, in `SSJ`, run `node scripts/convert-site-images.mjs` (makes `SSJ/media-upload/site`,
   155 WebP pictures, ~14 MB instead of 175 MB) → S3 → bucket → **Upload → Add folder** → pick `SSJ/media-upload/site`
   → Upload (it lands as `site/...`) → open one, e.g. `https://media.YOUR-DOMAIN/site/images/home/hero.webp` →
   Vercel → website project → Environment Variables → `NEXT_PUBLIC_MEDIA_URL=https://media.YOUR-DOMAIN` → **Redeploy**.
   Without that setting the website keeps using `public/` exactly as before; removing it switches back.
   The favicon, the app icon and the pictures drawn into the card and certificate downloads stay in `public/` on purpose.
5. Keep Cloudinary 30 days. When its **Usage** page shows no more traffic, close the account.

If anything looks wrong at any step: the old Cloudinary links still work, so putting `MEDIA_STORE` back to
`cloudinary` (or redeploying the previous website) restores the old state in minutes.
