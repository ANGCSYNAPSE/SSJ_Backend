# Shyam Jagat platform guide (Phases 2–8)

How the platform added in Phases 2–8 is put together, how to put it live, and how to check it. The plan and the history of
decisions are in [PLATFORM_PLAN.md](PLATFORM_PLAN.md). The full request and response shapes are in Swagger (`/api/docs` on
the backend), which is generated from the comments above each route.

Three apps work together:

| App | Folder | Stack | Hosted |
| --- | --- | --- | --- |
| API | `SSJ_Backend` | Node + Express, Neon Postgres (`@neondatabase/serverless`) | Vercel (serverless) |
| Website | `SSJ` | Next.js 14 (App Router) | – |
| Admin panel | `SJ_Admin` | Vite + React | – |

---

## 1. Putting it live

### 1.1 Before you start

1. **Take a copy of the database.** In Neon, create a branch of the main branch (Branches → New branch). It is instant
   and free, and is your way back if anything goes wrong.
2. Make sure nothing is being edited in the admin panel while the migration runs (it takes a few seconds).

### 1.2 Run the migrations (backend)

The live database is at migration **057**. Phases 2–8 and the follow-up add eight migrations, which must run in order (the runner does this):

| Migration | Phase | What it adds |
| --- | --- | --- |
| `058_event_platform.sql` | 2 Events | Event fields and states, registrations by account (join, cancel, approval, attendance), reviews, the `certificates` table, `audit_logs` |
| `059_referral_network.sql` | 3 Referrals | `referral_rules` setting, `referral_ledger` (with a backfill of points already given), 20 milestones, achievements |
| `060_teams_membership.sql` | 4 Teams | Bodies tree (Management, India and its states/UTs, International), membership plans, designations, appointments, payment records, `team_rules` |
| `061_payment_upgrades.sql` | 5 Payments | Online team payments and refunds, discounts, designation change requests, payment allocations |
| `062_certificates.sql` | 6 Certificates | Certificate types (12) and templates (4), languages, more on each certificate, `users.name_translations` |
| `063_seva_activities.sql` | 7 Seva | Seva activities and participations; seva points join the points ledger |
| `064_admin_roles.sql` | Roles | Admin roles with permissions (8 ready-made), `users.admin_role_id`. Every existing admin stays a full admin |
| `065_event_team_audience.sql` | Events | `events.audience_team`: announce an event to team members by team, designation and body |

```bash
cd SSJ_Backend
npm run migrate
```

Every migration only adds (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`): nothing is deleted, and running it twice changes
nothing. Until a migration has run, the features that need it answer **503 "The database needs its update first"** (or
quietly show nothing, for lists), so the order in which code and migrations go live does not break pages.

### 1.3 Settings to check

**Backend (Vercel environment variables)**

| Variable | Why it matters now |
| --- | --- |
| `SITE_URL` | The website's real address. Certificate QR codes and links, and the admin's certificate previews, use it. |
| `ADMIN_URL`, `CORS_ORIGINS` | Must include the website and admin addresses. |
| `PAYMENTS_PAUSED` | `true` (the default) keeps online payment off; people are told the team will collect. Set `false` to turn on "Pay now". |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Needed for online payments and refunds. The webhook now also tells people when a registration payment fails. |
| `CLOUDINARY_*` | Uploads (certificate backgrounds, logos, signatures, seva photos). |
| `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | As before. |

**Website**: `NEXT_PUBLIC_API_URL` (the backend), `NEXT_PUBLIC_SITE_URL` (its own address).

**Admin panel**: `VITE_API_BASE_URL` (the backend's `/api/v1`), and optionally `VITE_SITE_URL` (the website, if it
differs from the backend's `SITE_URL`). The admin draws certificate previews by opening the website's
`/certificate-preview` page in a frame, so the website must be live with this update for previews to work.

### 1.4 Deploy

1. Backend (after the migration).
2. Website.
3. Admin panel.

### 1.5 After deploying: a ten-minute check

1. Open `/api/v1/health` on the backend.
2. Admin → Teams & Membership: the three teams and their bodies appear.
3. Admin → Certificates: 12 types and 4 templates appear; a template's preview draws.
4. Website → `/team`: the directory opens (no longer the old "coming soon" pages).
5. Website → Profile: all 13 sections open; Overview shows your membership ID and points.
6. Create a test event, join it from a test account, approve the registration, issue a certificate, open
   `/certificates/<number>` and scan its QR code.

If something is wrong, roll the code back in Vercel. The database can stay: everything added is extra tables and columns
that the older code ignores. To undo the database too, restore from the branch made in 1.1.

---

## 2. What each part does

### 2.1 Events (Phase 2)

States `draft | published | cancelled` (a published event with a future `publishAt` is announced when that time comes);
the phase (`upcoming | live | ended`) follows the dates. Audience:
everyone, members, volunteers, artists, team members (by team, designation and body, with everything below it), or chosen people. People join as attendee, volunteer or artist; approval is
automatic or by the team. Attendance is marked once an event has begun. Certificates follow the event's rule:
`enrolled | participated | attended | completed` (joining alone never earns an attendance certificate).

### 2.2 Referrals and points (Phase 3)

One ledger (`referral_ledger`) holds every point: `welcome`, `referral` (by level), `milestone`, `adjustment` (by the
team, with a reason) and `seva` (Phase 7). Each credit has a unique key, so nothing is paid twice. Rules in
`app_settings.referral_rules`: joiner 100, level 1 = 50, level 2 = 10, deeper 0 (all editable).

Each member's profile also shows their referral link as a QR code (with the logo), to download and print.

### 2.3 Teams and membership (Phase 4)

Three teams, each a tree of bodies. People hold a designation in a body, and one membership category. What someone owes is
always worked out from records, never stored:

```
owed = dearest membership category held + Σ (designation fee − discount) of live, non-complimentary appointments
     − every verified payment (the ₹1,100 joining fee included), refunds taken off
```

Volunteers are exempt from exempt categories (`team_rules`). The admin can register a person directly (new or existing),
with a payment, as complimentary (with a reason), or to pay later.

### 2.4 Payments and designation changes (Phase 5)

A change (upgrade, downgrade, move) has its own price: the new total less everything paid. The designation changes only
when the change is paid (or waived) and approved. Each verified payment is allocated to what it paid for (oldest payment
first; membership, then designations; the rest is credit). Downgrades leave credit; refunds are the team's decision.

### 2.5 Certificates (Phase 6)

A **type** says what a certificate is for, who earns it and its words in each language. A **template** says how it looks
(drawn design or uploaded background, logo, seal, QR code, up to 3 signatories). Every certificate is numbered
(`SJ-2026-XXXXXXX`) and checked at `/certificates/<number>`. Rules: `membership | volunteer | referrals` (issued to those who
qualify), `event` (by the event), `team` (automatic: issued on approval, replaced when the designation changes, ended
with the appointment), `seva` (on verification), `manual`. A name is shown in another language only as the person (or the
team) saved it.

### 2.6 Seva activities and the profile (Phase 7)

Seva **activities** (time given) are separate from seva **donations** (money). People join an activity or report seva they
did; only the team's verification makes it count: points go to the ledger (`seva:<id>`), and a Seva Participation
certificate is issued where it gives one. Undoing a verification reverses both.

The profile has the brief's 13 sections: Overview, Personal information, My events, My seva activities, My certificates,
My team & designation, My membership, My referrals, Points & rewards, Payment history, Notifications, Reviews & feedback,
Account settings. My events has the brief's lists: Upcoming, Live now, Registered, Awaiting approval, Approved,
Cancelled, Completed, Expired, All (each with its count; only events the person registered for). Older links (`#profile`, `#card`, `#registrations`, `#gallery`, `#messages`, `#my-card`,
`#certificate`) still open the right place.

### 2.7 Admin roles and permissions

An admin **without a role is a full admin** and may do everything, as every admin did before roles existed, so nobody
loses access when migration 064 runs. Giving an admin a role (Admin Roles page) limits them to its permissions: users,
registrations review, events (manage / registrations), seva (manage / verify), teams (structure / approve), money
(record / refund / donations), certificates (issue / revoke / design), referrals, notifications, website content, site
settings. Eight roles come ready (Event coordinator, Team coordinator, Accounts, Certificates officer, Seva coordinator,
Registrations reviewer, Content editor, Communications); full admins can add and change roles.

Every `/admin` request is checked on the server, in one place (`src/middleware/permissions.js`), by its method and
path, so the menu hiding pages is only a convenience. Only a full admin can make someone an admin, give or change roles,
or use an admin route the table does not know yet; the last full admin cannot be given a role.

### 2.8 Admin dashboard

Under the older numbers, a **Platform** panel shows: total users, active memberships, volunteers, artists, the three
teams' members; events on now, upcoming and past; everything waiting for the team (event registrations, team applications
to approve or awaiting payment and the amount due, designation changes, seva to verify, certificates to approve); points
given, seva verified, certificates issued; and the team's last ten actions. Each number opens its page.

### 2.9 Notifications (Phase 8)

Stored in `notifications` and checked by the website every 15–20 seconds (the backend runs on Vercel, which cannot hold
Socket.IO connections; see 4). Each has a `dedupe_key`, so nobody is told the same thing twice. See section 3 for the
types and their buttons.

---

## 3. Notification events

Every notification has `kind` (`info | success | warning`), `category`, `title`, `message`, `link` and, where its pop-up
has buttons, `data.type`. The website's pop-up (`NotificationWatcher`) shows the title, message, time and the buttons
below; every button calls the real API. Using or closing a pop-up marks it read.

| `data.type` | Sent when | Pop-up buttons (API they call) | Name for a future socket event |
| --- | --- | --- | --- |
| `event_invite` (`role`, `slug`, `eventId`) | An event is published, to its audience (volunteers and artists are asked to help or perform) | Join / Join as volunteer / Join as artist (`POST /events/:slug/join`), View details | `event:published` |
| `event_registration` (`status`, `slug`) | Someone joins (received or confirmed), or the team approves, turns down or cancels | View details, Cancel my place (`POST /events/:slug/cancel`), unless turned down or cancelled | `event:registration:new`, `…:approved`, `…:rejected`, `…:cancelled` |
| `change_offer` (`changeId`) | The team offers a new designation | Accept (`POST /me/team/changes/:id/accept`), Decline (`…/decline`), View the offer | `designation:payment:requested` |
| `payment_request` (`appointmentId`, `amount`) | A team application needs payment | Pay now, View breakdown (profile → team), Decline (`POST /me/team/:id/withdraw`) | `designation:payment:requested` |
| `payment_failed` | A registration-fee payment (Razorpay webhook) or an online team payment fails | Try again | `payment:failed` |
| `seva_invite` (`activityId`) | A seva activity opens and the team announces it | Join (`POST /me/seva/:activityId/join`), View | – |
| `certificate` (`number`) | A certificate is issued (event, team, seva, by the team) | View certificate | `certificate:issued` |
| *(none)* | Payment received, refund, team approval/rejection/end, designation changed, change withdrawn, points earned, milestone, seva verified or not, certificate withdrawn, registration and volunteer approval, admin announcements | One button to the message's page | `payment:success`, `team:member:assigned`, `designation:updated`, `referral:reward:credited`, `notification:new` |

Read status: `POST /notifications/read` with `ids` (or none for all). The bell and the pop-ups share it.

Admin messages (Notifications page) can go to everyone, a group, or chosen people. Group filters: registration fee,
registered category, profile, volunteers, admin verification, and team members by **team**, **designation** and **body**
(a body includes everything below it; the three apply to the same appointment, so "Presidents in Rajasthan" works).

---

## 4. Adding Socket.IO later

Not built, by decision: the API runs on Vercel serverless functions, which cannot keep socket connections, and no new
packages were to be installed. To add instant delivery later:

1. Install `socket.io` (backend) and `socket.io-client` (website, admin).
2. Run a small always-on Socket.IO server (Render, Railway, Fly.io or a VPS), authenticating each connection with the
   same JWT and joining rooms `user:<id>`, `role:<role>`, `event:<id>`, `admin`.
3. Feed it from the database: a trigger on `INSERT INTO notifications` calling `pg_notify`, which the socket server
   `LISTEN`s to (on Neon's direct, non-pooled connection). The Vercel API then needs no change.
4. On the website, keep the 15–20 s check as the fallback when the socket is down.

The event names in section 3 are the ones to use.

---

## 5. Tests

### 5.1 Unit tests (no database)

```bash
cd SSJ_Backend
npm run test:unit
```

83 tests in `tests/unit`, run against a stand-in database (`tests/unit/support`), so they never touch Neon:

| File | Covers |
| --- | --- |
| `teamFees.test.js` | What someone owes, allocation of payments, the price of a designation change (the brief's ₹4,000 example) |
| `referralRules.test.js` | Points by level (the brief's examples), the admin's checks on rules |
| `teamCertificates.test.js` | Team certificates issued, replaced on a change, ended with the appointment |
| `sevaVerification.test.js` | Seva points once, certificates as the activity or team says, undo |
| `audience.test.js` | The team filters for admin messages build one correct query |
| `validators.test.js` | What the website and admin send (captured from the screens) is accepted; what must be refused is |
| `permissions.test.js` | Every admin route needs the right permission; only full admins make admins and change roles |

A new unit test sets `db.handle` (from `tests/unit/support/fakeDatabase.mjs`) to answer the queries the code makes.

### 5.2 API tests (need a database)

`npm test` runs `tests/*.test.js` against a real database through the API. **Do not point them at the live database.**
Use a Neon branch instead (free, nothing to download):

1. Neon → Branches → New branch from main (call it `tests`); copy its connection string.
2. Run the migrations on it: `DATABASE_URL=<branch url> npm run migrate`
3. Run the tests: `TEST_DATABASE_URL=<branch url> npm test`
4. Delete the branch afterwards, or reset it from main before the next run.

### 5.3 End-to-end checks (by hand, after the migration)

From the brief's Module 15, with two test accounts (A and B) and the admin:

**A. Events**
- [ ] Admin publishes an event for volunteers; B (a volunteer) gets "Volunteers needed" with **Join as volunteer**.
- [ ] B joins from the pop-up; the registration appears in Admin → Events → Manage, waiting.
- [ ] Admin approves; B gets "You're confirmed". B cancels from the pop-up; Admin sees it cancelled.
- [ ] After the event: attendance marked, certificates issued only to those who meet the rule; B reviews the event.

**B. Referrals**
- [ ] B signs up with A's code: B +100, A +50. C signs up with B's code: C +100, B +50, A +10.
- [ ] Admin adjusts A's points with a reason; it shows in A's Points & rewards.

**C. Team registration**
- [ ] A applies for Secretary (₹1,100) in Jaipur with the ₹1,100 joining fee paid: nothing due, waiting for approval.
- [ ] Admin approves; A gets "You're on the team" and a National Team certificate.

**D. Payment upgrade**
- [ ] Admin offers A President (₹5,100): A sees ₹2,900 due (₹5,100 − ₹1,100 − ₹1,100), with Accept / Decline.
- [ ] A accepts; Admin records ₹2,900; Admin approves: A is President, the old certificate shows "replaced", a new one is issued.

**E. Admin manual registration**
- [ ] Admin registers a new person as complimentary Trustee with a reason; the person appears in the directory.

**F. Certificates**
- [ ] Admin edits a template (signatory added); the preview shows it.
- [ ] A saves a Hindi name; A's certificate in Hindi shows it; in English the English name.
- [ ] Revoke a certificate: its page shows "no longer valid"; the QR code opens the same page.

**G. Notifications**
- [ ] Each pop-up above shows the right buttons, and using one marks it read (the bell count drops).
- [ ] Admin sends a message to "National Team, President, Rajasthan": only those people get it.
- [ ] A signed-out user sees their messages when they sign in again (stored, not lost).

---

## 6. Where the code is

| Area | Backend (`SSJ_Backend/src`) | Website (`SSJ/src`) | Admin (`SJ_Admin/src`) |
| --- | --- | --- | --- |
| Events | `services/events.service.js`, `routes/events.routes.js` | `app/(site)/events`, `components/events`, `components/profile/MyEvents.tsx` | `pages/events`, `components/events` |
| Referrals | `services/referrals.service.js`, `routes/referrals.routes.js` | `components/profile/ReferralSection.tsx`, `ReferralNetwork.tsx` | `pages/referrals`, `components/referrals` |
| Teams | `services/teams.service.js`, `routes/teams.routes.js` | `app/(site)/team`, `components/team`, `components/profile/MyTeam.tsx` | `pages/teams/Teams.tsx`, `components/teams` |
| Payments & changes | `services/teamPayments.service.js` | `components/profile/MyTeam.tsx` | `components/teams/ChangesPanel.tsx`, `StatementDialog.tsx` |
| Certificates | `services/certificates.service.js`, `routes/certificates.routes.js` | `lib/certificate.ts`, `lib/issuedCertificate.ts`, `app/(site)/certificates/[number]`, `app/certificate-preview` | `pages/certificates`, `components/certificates` |
| Seva activities | `services/sevaActivities.service.js`, `routes/seva.routes.js` | `components/profile/MySeva.tsx` | `pages/seva`, `components/seva` |
| Profile overview | `services/overview.service.js` | `app/(profile)/profile/page.tsx`, `components/profile/ProfileSections.tsx` | – |
| Notifications | `models/notification.model.js`, `services/audience.service.js` | `components/notifications/NotificationWatcher.tsx`, `components/ui/Toast.tsx` | `pages/notifications/Notifications.tsx` |

### API added in Phases 2–8

All under `/api/v1`. "Me" routes need sign-in; `/admin/*` needs an admin.

| Area | Public | Me | Admin |
| --- | --- | --- | --- |
| Events | `GET /events`, `GET /events/:idOrSlug`, `POST /events/:idOrSlug/join`, `…/cancel`, `…/reviews` | `GET /me/events` | `/admin/events` (list, create, edit, delete, announce, registrations and bulk decisions, reviews, certificates, revoke) |
| Referrals | `GET /referrals/:code` | `GET /me/referrals`, `/tree`, `/ledger` | `/admin/referrals` (overview, rules, milestones, tree, recalculate, reverse, adjust, person) |
| Teams | `GET /teams`, `/teams/bodies/:id/members`, `/teams/bodies/:id/designations`, `POST /teams/quote`, `/teams/apply` | `GET /me/team`, `POST /me/team/pay`, `/pay/verify`, `/changes/:id/accept`, `/decline`, `/:id/change`, `/:id/withdraw` | `/admin/teams` (rules, bodies, plans, designations, appointments, complimentary, payments, refunds, discounts, changes, balance, statement, register) |
| Certificates | `GET /certificates/verify/:number` | `GET /me/certificates`, `GET`/`PUT /me/certificates/names` | `/admin/certificates` (setup, list, types, templates, languages, eligible, issue, approve, reject, revoke, reissue, names) |
| Seva | `GET /seva-activities` | `GET /me/seva`, `POST /me/seva/report`, `/:activityId/join`, `/:id/cancel` | `/admin/seva-activities` (list, create, edit, delete, participations, verify, reject, undo) |
| Profile | – | `GET /me/overview`, `GET /me/reviews` | – |
| Messages | – | `GET /notifications`, `POST /notifications/read` | `POST /admin/notifications/audience`, `/broadcast` (new team filters) |
