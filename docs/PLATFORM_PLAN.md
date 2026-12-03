# Shyam Jagat: platform upgrade, audit and plan

Written 2 December 2026, before building, from the three projects (`SSJ` website, `SJ_Admin`, `SSJ_Backend`) and the
prototype `shyam-jagat-end-to-end-team.html`.

## 1. What already exists (and what each module builds on)

| Area | Already working | Missing for the brief |
|---|---|---|
| **Events** | `events` table (title, description, image, location, start/end, type, published, venue, capacity, organiser, contact, slug, SEO). Admin list, calendar and editor. Public list and detail page. | Draft/scheduled/cancelled states, registration window, audience, gallery, required volunteers/artists, custom fields. `event_volunteers` is an anonymous form (name/email/phone), **not linked to accounts**: no join/cancel, approval, attendance, reviews, certificates or expiry. |
| **Notifications** | `notifications` table with categories, dedupe keys, read/unread and admin broadcasts to audiences (all, members, volunteers, a category, chosen people). Website bell and pop-ups, refreshed every 15–20 s. | Real-time delivery, action buttons (Join, Pay now, Accept), event/role audiences. **No Socket.IO.** |
| **Referrals** | Code and link per account, one level: joiner +100, referrer +50 (`referrals` table). Profile Refer & Earn, admin overview. Volunteer-only accounts excluded. | Multi-level tree, points ledger, level-2+ rewards, milestones, tree views, manual adjustments with audit. |
| **Certificates** | One appreciation certificate drawn in the browser (5 designs, English/Hindi, Hindi name), public card/certificate page. | Stored certificates with numbers, types, templates, eligibility, issue/revoke, verification, bulk issue. |
| **Membership & payments** | One registration fee (₹1,100, part payments from ₹501, admin-editable), Razorpay (online payment **paused** with a Skip option), manual payments by admin, refunds, receipts/invoices, seva donations with receipts, profile transactions. | Membership categories, designation fees, payment allocation ledger, upgrade requests ("pay only the difference"). |
| **Teams** | `team_members` (sections: trustee, management, advisory, state leadership, district), `team_profiles` (chairman, mukhya trustee), `state_chapters`, and **mostly hard-coded** team pages on the website (`lib/stateTeams.ts`). Admin "Team & Leadership" is a "coming soon" page. | Geographical bodies tree, departments, designations, team registration with approval, admin manual registration, public directory from the database. |
| **Users & roles** | `role` is member / artist / temple_admin / admin; only "admin" is checked. Volunteers (`volunteers` table, approval). Volunteer-only short profile. | Permissions (who may approve, pay out, issue), audit log. |
| **Seva** | Seva **donations** (money) with admin management, receipts and the home-page band. | Seva **participation** (time given at an activity), verification, points, certificates. |

The prototype HTML is a browser-only demo (all data in `localStorage`, simulated payments). Kept from it: the
body tree (Country → State → District → City → Town/Sector/Village/Society/Locality), the three entry points (Management,
National – India, International), the six-step registration wizard, membership categories with fees, and designations with
a fee and "needs approval". Corrected: its designation list ("Coordinator", "Chairperson", "Managing Trustee" for every
team) is replaced by per-team designations from the brief, all editable by the admin.

## 2. Hard constraints found

1. **Real-time on Vercel.** The backend runs as Vercel serverless functions, which cannot hold Socket.IO connections. Socket.IO
   needs a small always-on server elsewhere (Render, Railway, Fly), or a hosted real-time service (Pusher, Ably). The
   backend writes every notification to the database first in all cases, so nothing is lost, and the real-time layer only
   delivers it faster.
2. **Online payment is paused** (Razorpay not working). Designation and membership payments use the same path, so until it
   works they are recorded by an admin (cash, UPI, bank, cheque, complimentary) or skipped.
3. **No test database.** The backend tests run against the live database, so they are not run. Automated tests for this work
   need a separate database (a free Neon branch).
4. **Size.** This is several weeks of work. It is built in phases; each phase is usable on its own and is checked before the next.

## 3. Decisions taken (all editable later from the admin panel)

- **Referral points:** level 1 (direct) 50, level 2 = 10 per qualifying referral, level 3 and deeper 0 until the admin sets a
  value; joiner 100. Every credit is a ledger row with a unique key (no double credit). Milestones use the 20 network targets
  from the brief; their points and benefits start at 0 / empty.
- **Membership categories** start as Sadasya (free), Karyakarta ₹11,000, Sanrakshak ₹21,000, Sevadar ₹1,01,000; designation
  fees start at ₹0 and are set by the admin. Categories and designations are independent.
- **Upgrades** charge `new total − verified earlier payments`, worked out on the server, with an allocation ledger.
- **Volunteers** stay free; whether a volunteer may also hold a paid designation is an admin switch.
- Existing hard-coded team pages stay until the new directory has members, then point to it.

### Your answers (2 December 2026)

- **Real-time: later.** The website keeps its 15–20 s refresh; every notification is stored in the database with its actions,
  so Socket.IO can be added in phase 8 without changing anything else.
- **₹1,100 stays the joining fee** and counts towards any later category or designation (₹5,100 − ₹1,100 = ₹4,000).
- **No database tests**: checks run on a stand-in database and in the browser preview.
- **Events first.**

## 4. Phases

| # | Phase | Delivers |
|---|---|---|
| 1 | Foundations | Permissions (admin roles), audit log, points ledger, one notification service (database first, real-time later). |
| 2 | **Events** (first) | Event fields and states, audience, join/cancel by account (volunteer and artist tables), approval, attendance, capacity, expiry, reviews, event certificates; admin screens; website list and detail; profile My Events. |
| 3 | **Referrals** | Multi-level tree, ledger, level rules, milestones, own-tree view (no upline), admin full tree and adjustments. |
| 4 | **Teams & membership** | Bodies tree, departments, designations, membership categories, team registration wizard with approval, admin manual registration, public directory. |
| 5 | **Payments & upgrades** | Payment ledger and allocations, designation change requests (Pay now / Decline), refunds, breakdowns. |
| 6 | **Certificates** | Types and templates, multilingual text, numbered issue, revoke, verify by number/QR, bulk issue, profile section. |
| 7 | **Seva activities & profile** | Seva participation and verification; profile reorganised into the 13 sections; admin navigation regrouped. |
| 8 | **Real-time** | Socket.IO server with authenticated rooms (user, role, event, admin), reconnection, acknowledgements; pop-ups with actions. |
| 9 | Tests & documents | Automated tests on a test database, API and socket event documents, deployment steps. |

Each phase ends with: migrations (run by you), backend checks, the admin and website checked in a browser, and a short report.

## Progress

- **Phase 2 (Events): built.** Migration 058. Admin form, list tabs and manage page; site join/cancel, reviews, certificates
  (`/certificates/<number>`); profile "My events".
- **Phase 3 (Referrals): built.** Migration 059. Points by level (`referral_rules` in app_settings: joiner 100, level 1 = 50,
  level 2 = 10, deeper 0), `referral_ledger` (one unique key per credit, so nothing pays twice), 20 milestones (points and
  benefits 0 / empty), admin adjustments and reversals with audit log, "credit earlier referrals" (fills in what today's rules
  would have paid; not run automatically). Members see only their own network, never anyone above them.
- Neither migration has been run against a real database yet; their SQL was checked by hand only.
- **Phase 4 (Teams & membership): built.** Migration 060. Bodies per team (the 12 departments and India's 36 states and
  UTs seeded), membership categories, designations from the brief (fees ₹0; the proposed National list off), applications,
  team-recorded payments, admin registration. Fees: everything held − every verified payment (₹1,100 counts).
- **Phase 5 (Payments & upgrades): built.** Migration 061. Designation change requests (offered by the team or asked for;
  changed only after payment/waiver and approval; declining keeps the current one), payment allocation ledger, online "Pay
  now" through the existing Razorpay setup when PAYMENTS_PAUSED is off, refunds (Razorpay for online ones), discounts,
  per-person statements. Downgrades leave the difference as credit; refunds are the admin's decision.
- **Phase 6 (Certificates): built.** Migration 062. 12 certificate types (words in English and Hindi, rule, template,
  approval) and 4 templates (drawn design or uploaded background, logo, seal, QR code, up to 3 signatories; none by
  default). Every certificate is numbered and checked at `/certificates/<number>` (any language its type has words for;
  PDF, picture, print, share). Team certificates follow appointments (issued on approval, replaced on a designation change,
  ended when the appointment ends). Admin: issued / waiting / issue (individually or in bulk, by rule) / types / templates /
  languages, reissue and revoke with audit. Names in other languages are only those saved by the person or the admin
  (`users.name_translations`). Admin previews are drawn by the website's `/certificate-preview` page (VITE_SITE_URL, or
  the backend's SITE_URL).
- **Phase 7 (Seva activities & profile): built.** Migration 063. `seva_activities` (announced by the team, optionally to
  volunteers or everyone) and `seva_participations` (joined, or reported by the person; verified / not verified / withdrawn).
  Only a verified seva counts: its points go into the points ledger (kind `seva`, key `seva:<id>`) and a Seva Participation
  certificate is issued where it gives one; undoing reverses the points and revokes the certificate. Profile regrouped into
  the 13 sections (old `#profile`, `#card`, `#registrations`, `#gallery`, `#messages` links still work), with `/me/overview`
  (facts from real records) and `/me/reviews`. Admin: Seva Activities page; menu regrouped by module (Management, Events &
  Seva, Registration, Finance, Rewards & Certificates, Directory, Content, Messages).
- **Phase 8 (Real-time): Socket.IO not built, by decision.** The backend runs on Vercel serverless, which cannot hold
  socket connections, and no new packages were to be installed; messages keep arriving by polling (every 15–20 s).
  Done instead: all 19 situations in Module 9 now send a stored message (added: payment failed, for the registration fee
  via the Razorpay webhook and for team payments); pop-ups show the time and act through the real APIs (event invite:
  Join; registration: Cancel my place; designation offer: Accept / Decline; payment request: Pay now / breakdown /
  Decline; seva invite: Join; certificate: View); using or dismissing a pop-up marks it read. Admin messages can target
  volunteers and team members by team, designation and body (and everything below it). To add Socket.IO later: an
  always-on server (Render/Railway/VPS) for the socket, fed by the same stored notifications.
- **Phase 9 (Tests & documents): done.** `npm run test:unit`: 67 tests with no database (fees, allocation, change price,
  referral levels, team certificates, seva verification, team audiences, and every new form's checks). API tests
  (`npm test`) still need a database: run them on a Neon branch via `TEST_DATABASE_URL`. How to put Phases 2–8 live, the
  notification events, the API list and an end-to-end checklist are in [PLATFORM_GUIDE.md](PLATFORM_GUIDE.md).
- **Follow-up (roles, dashboard, event lists): built.** Migration 064 adds admin roles (an admin without a role stays a
  full admin); every /admin request is checked in `middleware/permissions.js`; Admin Roles page; the menu shows only what
  a role allows. Admin dashboard has a Platform panel (`GET /admin/dashboard/platform`). My events shows the brief's eight
  lists. 81 unit tests.
- **Follow-up 2: built.** Migration 065: events can be announced to team members (by team, designation and body);
  referral QR code on the profile; Hindi names for the event lists. 83 unit tests.
