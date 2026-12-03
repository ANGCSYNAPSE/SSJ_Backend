# Moving the Shyam Jagat API to AWS, images to S3, and real-time notifications

Written 3 December 2026. Prices are approximate list prices in US dollars and change from time to time: check them in the
AWS Pricing Calculator (https://calculator.aws) before you buy.

---

## 0. First: why you see "Too many requests, try again"

This message does **not** come from Vercel. It comes from our own API: `src/middleware/rateLimiter.js` allows
**300 requests per 15 minutes per IP address** for the whole API (`apiLimiter` in `src/app.js`). Three things use it up:

1. **The website sends every API call through its own Vercel server** (`next.config.mjs` forwards `/api/v1/*` to the
   API). The API takes the visitor's address from the last hop of the forwarding chain (`trust proxy` = 1), so many
   visitors can end up counted as one address and share one budget of 300.
2. **Polling.** Each open website tab asks for notifications every 15 s and every 20 s (about 7 calls a minute, ~105 per
   15 minutes) before the visitor does anything. The admin panel polls every 45 s and 60 s, and each admin page loads
   several lists at once. A team working from one office shares one address.
3. **On Vercel the counter is kept in the memory of each running copy of the API**, so limits are uneven and unpredictable.

**Moving to AWS on its own will not fix this.** The fix is in our code (about an hour of work, see section 6):

- count signed-in people by their account instead of their address, and visitors by their real address;
- a higher general limit for reading pages (e.g. 1,500 per 15 min), while keeping the strict limits on login, signup,
  OTP and the contact form;
- poll less often (and not at all while the tab is hidden), and later replace polling with real-time messages (section 5).

AWS still helps: one always-on server keeps one consistent counter, has no cold starts, and is what real-time
notifications need (Vercel functions cannot hold a connection open).

---

## 1. The target setup

| Part | Where | Why |
| --- | --- | --- |
| API (Express, `npm start`) | **AWS Lightsail** instance, Ubuntu 24.04, 2 GB plan | Fixed monthly price, simple console, includes a static IP and 3 TB of traffic |
| Real-time notifications | **Socket.IO on the same server** | No extra cost |
| Database | **Neon** (your new live-only database) | Unchanged; only the connection string changes |
| Images and uploads | **S3 bucket** + **CloudFront** | Cheap, durable storage; served fast across India |
| Website (Next.js) and admin (Vite) | **Stay on Vercel** | Front-end hosting is not the problem; only their API address changes |

**Pick one region for both the server and the database.** Each API request makes several database queries, and a
server far from its database is slow. In the Neon console, check which region your live database is in:

- Neon in **AWS Asia Pacific (Mumbai)** → put the server in **Mumbai (ap-south-1)**;
- Neon in **AWS Asia Pacific (Singapore)** → put the server in **Singapore (ap-southeast-1)**.

(EC2 is the alternative to Lightsail: a `t4g.small` costs about the same but has more settings to manage. Lightsail is
recommended unless your team already uses EC2.)

---

## 2. AWS account (once)

1. Go to https://aws.amazon.com → **Create an AWS account**. Use a company email address, and add a card for billing.
2. Sign in as the root user → top right menu → **Security credentials** → **Assign MFA device** (an authenticator app).
3. Open **IAM** → **Users** → **Create user**, e.g. `shyamjagat-admin`, with console access and the
   `AdministratorAccess` policy. Add MFA to it as well. Use this user from now on, not the root user.
4. Open **Billing and Cost Management** → **Budgets** → **Create budget** → a monthly cost budget of $30 that emails
   you at 80 %.
5. In the top bar, choose the region from section 1 (Mumbai or Singapore) before creating anything.

---

## 3. Images: S3 bucket and CloudFront

Uploaded images go to Cloudinary today (`src/services/cloudinary.service.js`).

### 3.1 Create the bucket

1. **S3** → **Create bucket**. Name: e.g. `shyamjagat-media` (names are worldwide, so add a suffix if it is taken).
   Region: the one from section 1.
2. Keep **Block all public access** turned **on**. Only CloudFront will read the files.
3. Keep **Bucket versioning** on, so a file that is deleted or replaced by mistake can be restored.

### 3.2 Serve it through CloudFront

1. **CloudFront** → **Create distribution**. Origin: the bucket. **Origin access**: *Origin access control settings*
   → **Create new OAC**.
2. Viewer protocol: **Redirect HTTP to HTTPS**. Cache policy: **CachingOptimized**. Price class: **All edge locations**,
   or one that includes India.
3. Create it, then press **Copy policy** in the yellow banner, and paste it into the bucket's **Permissions → Bucket policy**.
4. Optional: a custom name such as `media.<your-domain>`. Request a certificate in **Certificate Manager** in
   **us-east-1** (CloudFront requires that region), add it as an *Alternate domain name*, and point a CNAME record at
   the distribution.
5. Note the address, e.g. `https://d123abc.cloudfront.net`. It becomes `MEDIA_BASE_URL`.

### 3.3 A key the API uses to upload

1. **IAM** → **Policies** → **Create policy** (JSON), replacing the bucket name:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": ["s3:PutObject", "s3:DeleteObject", "s3:GetObject"],
       "Resource": "arn:aws:s3:::shyamjagat-media/*"
     }]
   }
   ```

2. **IAM** → **Users** → **Create user** `ssj-api-uploader` (no console access) → attach that policy →
   **Security credentials** → **Create access key** (*Application running outside AWS*). Keep the key ID and secret
   safe. They go only into the server's `.env`, never into git or chat.

### 3.4 Code change (to be done in the repository)

- Add an S3 upload service next to the Cloudinary one: `@aws-sdk/client-s3`, `PutObjectCommand`, key
  `uploads/<folder>/<yyyy>/<mm>/<random>.<ext>`. Return `MEDIA_BASE_URL + "/" + key` as the image address.
- Choose the store with an env setting (`MEDIA_STORE=s3` or `cloudinary`), so we can switch back if needed.
- Images already on Cloudinary keep working, because their full addresses are stored in the database. They can be copied
  to S3 later with a script that downloads each one, uploads it and updates the database. That step **writes to the live
  database**, so it is done only with your go-ahead and after a Neon backup branch.
- Add `res.cloudinary.com` and the CloudFront domain to `images.remotePatterns` in the website's `next.config.mjs`.

New `.env` settings for the API:

```
MEDIA_STORE=s3
AWS_REGION=ap-south-1            # or ap-southeast-1
S3_BUCKET=shyamjagat-media
MEDIA_BASE_URL=https://d123abc.cloudfront.net
AWS_ACCESS_KEY_ID=...            # from 3.3
AWS_SECRET_ACCESS_KEY=...
```

---

## 4. The API server on Lightsail

### 4.1 The live Neon database

1. Neon console → your live project → **Connection details** → choose the **pooled** connection string
   (the host contains `-pooler`). It becomes `DATABASE_URL`.
2. From your computer, inside `SSJ_Backend`, create the tables in the new live database:
   `DATABASE_URL="<live string>" npm run migrate`.
3. If data must come from the current database: `pg_dump` from the old database and `pg_restore` into the new one,
   **before** running the migrations, or ask for a copy script. Take a Neon **branch** of the live database first, as
   a restore point.
4. Neon → **Settings**: check the **history retention** (point-in-time restore) on your plan.

### 4.2 Create the instance

1. **Lightsail** (https://lightsail.aws.amazon.com) → **Create instance** → region from section 1 → **Linux/Unix** →
   **OS only: Ubuntu 24.04 LTS** → plan **2 GB RAM, 2 vCPU** → name `ssj-api` → **Create**.
2. **Networking** tab → **Create static IP** and attach it to `ssj-api`.
3. **Networking** → IPv4 firewall: keep **SSH 22**, and add **HTTP 80** and **HTTPS 443**.
4. **Snapshots** tab → turn on **Automatic snapshots** (daily).
5. At your domain's DNS provider, add an **A record** `api.<your-domain>` → the static IP. Use a short TTL (300) until
   the move is finished.

### 4.3 Set up the server (in the browser SSH window, or `ssh ubuntu@<static-ip>`)

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install nginx git
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt -y install nodejs
sudo npm install -g pm2
sudo snap install --classic certbot && sudo ln -s /snap/bin/certbot /usr/bin/certbot
```

Get the code. Create a **read-only deploy key** in GitHub (repo → Settings → Deploy keys) from
`ssh-keygen -t ed25519 -f ~/.ssh/ssj_deploy`, then:

```bash
git clone git@github.com:<org>/SSJ_Backend.git ~/ssj-api && cd ~/ssj-api
npm ci --omit=dev
nano .env     # copy every setting from Vercel's environment variables, plus the S3 ones from 3.4
              # NODE_ENV=production   PORT=5000   DATABASE_URL=<live pooled string>
chmod 600 .env
pm2 start src/server.js --name ssj-api
pm2 startup systemd -u ubuntu --hp /home/ubuntu   # run the command it prints
pm2 save
pm2 install pm2-logrotate
```

### 4.4 Nginx in front, with HTTPS

`sudo nano /etc/nginx/sites-available/ssj-api`:

```nginx
server {
    server_name api.<your-domain>;
    client_max_body_size 12m;            # at least MAX_UPLOAD_MB

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # for Socket.IO (section 5)
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/ssj-api /etc/nginx/sites-enabled/
sudo rm /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.<your-domain>      # free certificate that renews itself
```

Check it: open `https://api.<your-domain>/api/v1/health` (or the docs page) in a browser.

### 4.5 Switch over

1. In the server's `.env`:
   - `CORS_ORIGINS` = the website and admin addresses;
   - `ADMIN_URL` = the admin address.

   Then run `pm2 restart ssj-api --update-env`.
2. **Razorpay dashboard** → Webhooks: change the URL to `https://api.<your-domain>/api/v1/...` (same path as today).
3. **Google Cloud console** → OAuth client: add the new API address to the authorised origins and redirect addresses,
   if the API uses them.
4. **Vercel → website project** → Environment variables: `NEXT_PUBLIC_API_URL=https://api.<your-domain>` → redeploy.
5. **Vercel → admin project**: `VITE_API_BASE_URL=https://api.<your-domain>/api/v1` → redeploy.
6. Test on the live site: sign up, log in, Google login, image upload, a ₹1 payment and its webhook, notifications,
   and the admin lists.
7. Keep the old Vercel API running for one week as a fallback, then remove it.

### 4.6 Deploying updates later

Either by hand:

```bash
cd ~/ssj-api && git pull && npm ci --omit=dev && npm run migrate && pm2 reload ssj-api
```

or with a GitHub Action that runs the same commands over SSH when `main` changes.

### 4.7 Keeping an eye on it

- `pm2 logs ssj-api` and `pm2 monit` show live logs and memory use.
- Add a free uptime check (e.g. UptimeRobot) on the health address.
- Restore points: Lightsail daily snapshots for the server, and Neon restore for the data.

---

## 5. Real-time notifications (Socket.IO)

### What changes for people

A notification, an event announcement or an admin approval appears **at once**, with no waiting for the next poll.
Polling every 15–20 s stops, which removes most of the API traffic and most "Too many requests" errors.

### Why it needs the AWS server

Socket.IO keeps one connection open per open tab. Vercel functions stop after each request, so they cannot do this.
The Lightsail server can.

### Steps (code work, in this order)

1. **API**:
   - Install `socket.io`.
   - In `src/server.js`, attach it to the HTTP server that `app.listen` returns, with the same CORS origins as Express.
2. **Who is connecting**:
   - When a tab connects, it sends its access token (or the login cookie).
   - The API checks the token, then puts the connection in rooms: `user:<id>`, plus `admins` for team accounts.
   - A connection without a valid token is refused.
3. **Send when something happens**: one small helper `notify(userIds, payload)` that
   - saves the notification in the database, as today;
   - emits `notification:new` to each `user:<id>` room.

   Call it from the places that create notifications today:
   - `NotificationModel` create;
   - event announcements;
   - seva and registration decisions;
   - `notification:removed` from `removeForEvent`.

   Send admin counters (`pending:changed`) to the `admins` room.
4. **Website**:
   - Install `socket.io-client`.
   - After login, one connection for the whole site, kept in a provider.
   - On `notification:new`, update the bell count and show the toast (`NotificationWatcher`).
   - Keep a slow fallback poll (every 3–5 minutes, and only while the tab is visible) in case the connection drops.
5. **Admin**: the same for the bell and the pending counts (`usePendingCounts`).
6. **Nginx**: the `Upgrade` and `Connection` lines in section 4.4 are already there for this.
7. **More than one server later?** Add the Redis adapter (`@socket.io/redis-adapter`) so all servers share rooms. One
   server does not need it.

### Monthly cost

| Option | Cost per month | Notes |
| --- | --- | --- |
| **Socket.IO on the same Lightsail server (recommended)** | **$0 extra** | A 2 GB server holds a few thousand open connections comfortably |
| AWS API Gateway WebSockets | ~$3–10 at 1,000 people online 8 h a day | About $1 per million messages and $0.25 per million connection-minutes, plus Lambda code to write |
| Pusher Channels | Free up to 100 connections; ~$49 for more | Hosted service; no server work, but a monthly fee |
| Ably | Free tier; ~$29 and up | Hosted service |
| Redis for several servers (only if needed) | Upstash free tier, or ElastiCache ~$12+ | Not needed with one server |

---

## 6. Rate-limit fix (code, can be done now, before or without AWS)

1. `keyGenerator`: the signed-in user's id when a valid token is present, otherwise the visitor's real IP address.
2. `apiLimiter`:
   - GET requests: 1,500 per 15 minutes.
   - Other requests: 300 per 15 minutes.
   - Leave `authLimiter`, `signupFlowLimiter`, `contactLimiter` and the OTP limits as they are.
3. Polling:
   - Website bell and watcher: once every 60 s, only while the tab is visible.
   - Admin: the same.

   These become 3–5 minute fallbacks after section 5.
4. Return a `Retry-After` header, and have the website and admin wait and retry once quietly, instead of showing the
   error straight away.

---

## 7. Monthly cost summary (approximate)

| Item | Cost per month |
| --- | --- |
| Lightsail 2 GB server (static IP and 3 TB traffic included) | ~$12 |
| Lightsail automatic snapshots (~40 GB) | ~$2 |
| S3 storage, 20 GB of images, plus requests | ~$1 |
| CloudFront (first 1 TB and 10 million requests a month are free) | $0 at today's traffic |
| Socket.IO on the same server | $0 |
| Neon live database | your current Neon plan, unchanged |
| Vercel for website and admin | your current Vercel plan, unchanged |
| **AWS total** | **about $15 a month** |
