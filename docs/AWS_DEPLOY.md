# Moving the SSJ backend to AWS (EC2)

What this covers: the Express API (`SSJ_Backend`) moves from Vercel to one AWS EC2 server.
What stays where it is for now: the database (Neon), uploaded pictures (Cloudinary), the website and the admin (Vercel).

Replace these placeholders everywhere below:

| Placeholder | Meaning |
|---|---|
| `api.YOUR-DOMAIN` | the new address for the API, e.g. `api.shyamjagat.org` |
| `YOUR-SERVER-IP` | the Elastic IP AWS gives you in step 3 |
| `ssj-key.pem` | the key file AWS downloads in step 2 |

---

## 0. Two decisions before you start

1. **Region: US East (Ohio), `us-east-2`.** The live database is on Neon in `us-east-2`. The API must sit next to it:
   every page makes many database calls, and each one crossing from Mumbai to the USA would make the site slower than today.
   Moving to Mumbai is a later step, done for the database and the server together (see the end).
2. **The API address.** Pick `api.YOUR-DOMAIN` and make sure you can add a DNS record for your domain.

## 1. Make the AWS account safe (once)

1. Sign in as the root user only to do this, then never again for daily work.
2. **IAM → Users → Create user** (for yourself), give it `AdministratorAccess`, turn on **MFA** for it and for root.
3. **Billing → Budgets → Create budget**: a monthly cost budget (e.g. $30) with an email alert.
4. From now on sign in with the IAM user. Top right, switch the region to **US East (Ohio)**.

## 2. Create the server (EC2)

**EC2 → Launch instance**

| Setting | Value |
|---|---|
| Name | `ssj-api` |
| Image | **Ubuntu Server 24.04 LTS** (64-bit x86) |
| Instance type | `t3.small` (2 GB memory) |
| Key pair | **Create new key pair** → name `ssj-key`, type RSA, format `.pem` → it downloads `ssj-key.pem`. Keep it safe; AWS can't give it again. |
| Network → Security group | Create one named `ssj-api-sg` with three rules: **SSH 22 from My IP**, **HTTP 80 from Anywhere**, **HTTPS 443 from Anywhere**. Never open 5000. |
| Storage | 20 GB gp3 |

Launch it.

## 3. Give it a fixed address (Elastic IP)

**EC2 → Elastic IPs → Allocate** → then **Actions → Associate** → pick `ssj-api`.
This is `YOUR-SERVER-IP`. (Without it the address changes on every restart.)

## 4. Connect from your Mac

In the **Terminal** app:

```bash
mv ~/Downloads/ssj-key.pem ~/.ssh/ && chmod 400 ~/.ssh/ssj-key.pem
```

```bash
ssh -i ~/.ssh/ssj-key.pem ubuntu@YOUR-SERVER-IP
```

Type `yes` the first time. Everything from step 5 to step 11 runs **on the server** (inside this ssh window).

## 5. Install the software on the server

```bash
sudo apt update && sudo apt upgrade -y && sudo apt install -y git nginx unattended-upgrades
```

Node.js 22 (long-term support) and PM2 (keeps the API running and restarts it after a crash or reboot):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs && sudo npm install -g pm2
```

Check: `node -v` shows v22, `pm2 -v` shows a version.

## 6. Get the code from GitHub

The repository is private, so give the server its own read-only key:

```bash
ssh-keygen -t ed25519 -C "ssj-api-server" -f ~/.ssh/id_ed25519 -N "" && cat ~/.ssh/id_ed25519.pub
```

Copy the line it prints. On GitHub: **ANGCSYNAPSE/SSJ_Backend → Settings → Deploy keys → Add deploy key**, paste it, leave "Allow write access" **off**.

```bash
cd ~ && git clone git@github.com:ANGCSYNAPSE/SSJ_Backend.git && cd SSJ_Backend && npm ci --omit=dev
```

## 7. The settings file (`.env`) on the server

Copy every **Production** value from **Vercel → the backend project → Settings → Environment Variables** into a file on the server.

```bash
nano ~/SSJ_Backend/.env
```

It must contain (values from Vercel; the ones written here are fixed):

```
NODE_ENV=production
PORT=5000
DATABASE_URL=...            (the live Neon address, same as Vercel)
JWT_ACCESS_SECRET=...       (same as Vercel, or everyone is signed out)
JWT_REFRESH_SECRET=...      (same as Vercel)
JWT_ACCESS_TTL=12h
JWT_REFRESH_TTL=7d
CORS_ORIGINS=https://<website address>,https://<admin address>
SITE_URL=https://<website address>
ADMIN_URL=https://<admin address>
API_PUBLIC_URL=https://api.YOUR-DOMAIN
PAYMENTS_PAUSED=false       (or true while payments are off)
CLOUDINARY_CLOUD_NAME=...   CLOUDINARY_API_KEY=...   CLOUDINARY_API_SECRET=...
SMTP_HOST=...  SMTP_PORT=...  SMTP_USER=...  SMTP_PASS=...  SMTP_FROM=...
RAZORPAY_KEY_ID=...  RAZORPAY_KEY_SECRET=...  RAZORPAY_WEBHOOK_SECRET=...
GOOGLE_CLIENT_ID=...
```

Also copy any of these that Vercel has: `MEDIA_STORE`, `SMS_PROVIDER`, `MSG91_*`, `SUPPORT_EMAIL`, `CONTACT_INBOX_EMAIL`, `MAX_UPLOAD_MB`, `BCRYPT_ROUNDS`.
**Do not add** `API_DOCS`, `ADMIN_TWO_STEP`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`.
**Do not copy** any `AWS_*` or `NEON_*` values from Vercel (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`,
`AWS_REGION`, `NEON_S3_*` …): those belong to Neon's storage, and on an AWS server they would override the server's own
AWS permission (see `AWS_MEDIA.md`).

Save (Ctrl+O, Enter, Ctrl+X), then lock the file so only you can read it:

```bash
chmod 600 ~/SSJ_Backend/.env
```

## 8. Start the API and keep it running

Try it once in the foreground:

```bash
cd ~/SSJ_Backend && npm start
```

You should see `Database connection established.` and `API listening`. Press Ctrl+C, then hand it to PM2:

```bash
pm2 start src/server.js --name ssj-api && pm2 save && pm2 startup
```

`pm2 startup` prints one `sudo env PATH=...` line: copy and run it (this restarts the API after a reboot). Then:

```bash
pm2 install pm2-logrotate && curl -s http://localhost:5000/api/v1/health
```

The last command should answer with a success message.

## 9. Point the API address at the server (DNS)

Where your domain's DNS is managed (GoDaddy, Cloudflare, Route 53 …) add:

| Type | Name | Value |
|---|---|---|
| A | `api` | `YOUR-SERVER-IP` |

If the DNS is on Cloudflare, set it to **DNS only** (grey cloud) until step 11 is done.
Check from your Mac after a few minutes: `ping api.YOUR-DOMAIN` shows `YOUR-SERVER-IP`.

## 10. Nginx in front of the API

```bash
sudo nano /etc/nginx/sites-available/ssj-api
```

Paste:

```nginx
server {
    listen 80;
    server_name api.YOUR-DOMAIN;

    # uploads: a little above MAX_UPLOAD_MB (8 MB by default)
    client_max_body_size 12m;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/ssj-api /etc/nginx/sites-enabled/ && sudo rm -f /etc/nginx/sites-enabled/default && sudo nginx -t && sudo systemctl reload nginx
```

(The API already trusts exactly one proxy in front of it — `app.set("trust proxy", 1)` — which is this Nginx. That keeps the sign-in limits counting real visitors.)

## 11. HTTPS certificate (free, renews itself)

```bash
sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d api.YOUR-DOMAIN --redirect -m <your email> --agree-tos -n
```

Check from your Mac:

```bash
curl -s https://api.YOUR-DOMAIN/api/v1/health
```

and `https://api.YOUR-DOMAIN/api/docs` must show **not found** (docs stay closed on live).

## 12. Switch the website and the admin to the new API

1. **Website** (Vercel → website project → Settings → Environment Variables): set `NEXT_PUBLIC_API_URL=https://api.YOUR-DOMAIN` → **Redeploy**.
2. **Admin**: the backend address is written in `SJ_Admin/vercel.json` (two lines, `/api/v1/` and `/uploads/`). Change `https://ssj-backend-three.vercel.app` to `https://api.YOUR-DOMAIN` in both, commit, push → Vercel redeploys.
   If the admin project also has `VITE_API_BASE_URL` set in Vercel, change it too.
3. **Razorpay dashboard → Settings → Webhooks**: change the webhook address(es) to
   `https://api.YOUR-DOMAIN/api/v1/payments/webhook` and `https://api.YOUR-DOMAIN/api/v1/donations/webhook` (keep the same secret).
4. Google sign-in needs no change (it is checked by client ID, not by the API's address).

## 13. Test on live

- Sign in and out on the website and on the admin; reload — still signed in.
- Open profile, team pages, events, blog; upload a profile photo.
- One small real payment (or a test payment if payments are paused) → the receipt email arrives, the admin shows it.
- Forgot password → the email with the code arrives.
- On the server: `pm2 logs ssj-api` shows the requests and no errors.

Keep the old Vercel backend as it is for a week. If anything is wrong, put the old address back in step 12 and redeploy — the site works again in a few minutes.

## 14. Every later update

On your Mac push to GitHub as usual; then on the server:

```bash
cd ~/SSJ_Backend && git pull && npm ci --omit=dev && npm run migrate && pm2 reload ssj-api
```

## 15. Looking after the server

- `pm2 status` / `pm2 logs ssj-api` — is it running, what is it doing.
- **EC2 → the instance → Actions → Monitor and troubleshoot → Manage CloudWatch alarms**: an alarm on "status check failed" that emails you.
- Security updates install themselves (`unattended-upgrades`); reboot once a month: `sudo reboot` (PM2 brings the API back).
- If your home IP changes and ssh stops working: EC2 → Security groups → `ssj-api-sg` → edit the SSH rule → My IP.

## Later: Mumbai, with the database

When you want the speed-up for India, move **both** together to `ap-south-1` (Mumbai):

1. The code change: the backend talks to the database through Neon's own driver (`@neondatabase/serverless`), which only works with Neon. It must switch to the standard `pg` driver before the database can move to Amazon RDS.
2. Create RDS PostgreSQL in Mumbai, copy the data with `pg_dump` / `pg_restore` in a short maintenance window, compare row counts, switch `DATABASE_URL`.
3. A new EC2 server in Mumbai (steps 2–11 again), then step 12 with the new address.
