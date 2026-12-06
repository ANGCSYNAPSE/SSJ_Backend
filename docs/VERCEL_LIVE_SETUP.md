# Putting the API on the new live Neon database (Vercel settings)

Written 3 December 2026.

## What is ready

| Item | Detail |
| --- | --- |
| Neon project | `shy-shape-62448438`, branch `production`, region **AWS US East 2 (Ohio)** |
| Live database | Postgres 18; migrations up to 065 applied (59 tables). It has no people or content yet. **Migrations 066, 067, 068, 069 and 070** still have to run, in that order: 066 (site settings, choosing your own referral code, sign out everywhere), 067 (points wallet: welcome and referral bonuses, master account share, spending points on payments), 068 (member upgrades: National … Village member levels and their prices), 069 (all 787 districts of India under their states in the National team), 070 (7 newer districts from the Government's LGD list; Shahdara switched off). See step 4. |
| Live storage | Private bucket `uploads` (Neon Object Storage) |
| Connection details | `SSJ_Backend/.env.production.local`. It is git-ignored: never commit it or paste it into chat. |
| Code | Uploads can go to Cloudinary (default) or the Neon bucket (`MEDIA_STORE=neon`). Files in the bucket are served at `/api/v1/media/...`. `vercel.json` runs the API in **Cleveland (`cle1`)**, next to the database. |

Your local `.env` still points at the development database. `neon deploy`, `neon env pull` and `neon checkout` write
into `.env`, so after running any of them, put the development values back (or run them in a copy of the folder).

## 1. Backend project on Vercel → Settings → Environment Variables (Production)

Copy each value from `.env.production.local`. Remove any quotes around the value when you paste it into Vercel.

| Name | Value |
| --- | --- |
| `DATABASE_URL` | the **pooled** `DATABASE_URL` (its host contains `-pooler`) |
| `MEDIA_STORE` | `neon` to store new uploads in the Neon bucket, or leave it unset to keep Cloudinary |
| `API_PUBLIC_URL` | the backend's public address, e.g. `https://ssj-backend-chi.vercel.app` |
| `NEON_S3_ENDPOINT` | the value of `AWS_ENDPOINT_URL_S3` |
| `NEON_S3_REGION` | `us-east-2` |
| `NEON_S3_ACCESS_KEY_ID` | the value of `AWS_ACCESS_KEY_ID` |
| `NEON_S3_SECRET_ACCESS_KEY` | the value of `AWS_SECRET_ACCESS_KEY` |
| `NEON_S3_BUCKET` | `uploads` |

Use the `NEON_S3_*` names, **not** `AWS_*`: Vercel reserves the `AWS_*` names and sets `AWS_REGION` to its own region,
which would point the storage client at the wrong place.

Keep all the other variables as they are (JWT secrets, Razorpay, SMTP, Google, Cloudinary, `CORS_ORIGINS`, `ADMIN_URL`).
The Cloudinary variables are still needed for pictures uploaded before the switch, and as the fallback store.

## 2. Backend project → Settings → Functions

1. **Function Region**: Cleveland, USA (East), `cle1`. `vercel.json` now sets this too. The database is in Ohio, so
   each of the several database queries in a request stays local instead of crossing the country.
2. **Fluid Compute**: turn it **on**. One running copy then serves many requests, so there are fewer cold starts and
   the rate-limit counter is shared by more requests.

## 3. Website project (Next.js) → Settings → Functions

Function Region: **Cleveland (`cle1`)** as well. The website forwards `/api/v1/*` to the backend, and its own
server-side pages call the API, so both should be in the same place.

No variable changes are needed for the website or admin while the backend keeps the same address. If the backend's
address changes, update `NEXT_PUBLIC_API_URL` (website) and `VITE_API_BASE_URL` (admin), then redeploy them.

## 4. Redeploy and check

1. Run the new migrations on the live database **before** the new code goes live: `npm run migrate` with
   `DATABASE_URL` set to the live database. Migration 066 adds `users.tokens_valid_after` and the
   `referral_code_aliases` table; 067 adds the points columns on seva and registration payments, the new point kinds and
   the `points_redemption` setting, and switches the referral rules to "direct referrer only"; 068 adds
   `users.member_level` and the `member_upgrades` table and the starting member levels. All three can be run again
   safely. Do the same on any other database the code runs against.
2. Backend project → **Deployments** → latest → **Redeploy**. Variable and region changes apply only to new deployments.
   Redeploy the website and the admin panel too, so all three run the same version.
3. Open `https://<backend>/api/v1/events`: it should answer with an empty list from the new database.
4. Create the first admin account (see below), sign in to the admin panel, upload a picture, and check it shows on the website.
   Then open **Settings** in the admin panel and fill in the contact details, social links and live darshan address,
   and in **Refer & Earn → Rules** check which account is the main account.
5. In **Refer & Earn → Rewards & redemption** check how many points make ₹1 and where points can be spent, and in
   **Registration → Member Upgrades** check the member levels and their prices.
5. Razorpay webhook, Google sign-in and email need no change while the backend address stays the same.

## 5. Before switching: decide about the data

The live database is empty. Choose one:

- **Start fresh**: create the first admin account, then add content through the admin panel.
- **Copy from the current database**: everything (users, events, payments, content), or only the content
  (events, blog, ads, plans) without test users and test payments.

Either way, take a Neon branch of `production` first, as a restore point.

## 6. "Too many requests": fixed in the code

- Signed-in people are counted by their account, not by their address, so visitors who share one address
  (or whose calls the website forwards) no longer use up each other's allowance.
- Reads (GET) get 2,000 per 15 minutes; changes get 400. Login, signup, codes and the contact form keep their tight limits.
- The website and the admin check for notifications once a minute, and only while the tab is open in front.
- If the server still says "Too many requests" on a read, the website and admin wait as long as it asks (at most
  5 seconds) and try once more, instead of showing an error.
