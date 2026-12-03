-- Teams and membership. Three teams (Management, National, International), each a tree of bodies (departments, states,
-- districts, cities, ... any type the admin names). People join a body with a designation and a membership category; the two
-- are independent. Fees are worked out on the server: what everything they hold costs, less every verified payment (so the
-- ₹1,100 joining fee counts towards a later designation). Payments are recorded by the team while online payment is paused.
-- Nothing here deletes anything; the older `team_members` / `state_chapters` tables (empty, unused) are left alone.

-- ── bodies: one tree per team ──
CREATE TABLE IF NOT EXISTS org_bodies (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team        VARCHAR(16)  NOT NULL CHECK (team IN ('management', 'national', 'international')),
  parent_id   UUID REFERENCES org_bodies(id) ON DELETE RESTRICT,  -- a body with bodies under it cannot be deleted
  name        VARCHAR(160) NOT NULL,
  type        VARCHAR(40)  NOT NULL,  -- Country, State, District, City, Village, Department, ... (the admin may add types)
  description VARCHAR(1000),
  sort_order  INTEGER      NOT NULL DEFAULT 0,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX IF NOT EXISTS org_bodies_parent_idx ON org_bodies (parent_id, sort_order, name);
-- one top body per team
CREATE UNIQUE INDEX IF NOT EXISTS org_bodies_one_root ON org_bodies (team) WHERE parent_id IS NULL;
-- no two bodies of the same name side by side
CREATE UNIQUE INDEX IF NOT EXISTS org_bodies_unique_name ON org_bodies (COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), team, lower(name));
DROP TRIGGER IF EXISTS org_bodies_set_updated_at ON org_bodies;
CREATE TRIGGER org_bodies_set_updated_at BEFORE UPDATE ON org_bodies FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO org_bodies (team, name, type, sort_order) VALUES
  ('management', 'Management Team', 'Management', 1),
  ('national', 'India', 'Country', 2),
  ('international', 'International', 'International', 3)
ON CONFLICT DO NOTHING;

-- the central departments (brief 5.4)
INSERT INTO org_bodies (team, parent_id, name, type, sort_order)
SELECT 'management', r.id, d.name, 'Department', d.n
  FROM org_bodies r,
       unnest(ARRAY['Central Leadership', 'Administration & Operations', 'Finance & Accounts', 'Membership & Registration',
                    'Seva & Social Welfare', 'Events & Cultural Activities', 'Artist Coordination', 'Volunteer Management',
                    'Media & Communications', 'IT & Digital Operations', 'Legal & Compliance', 'Public Relations'])
         WITH ORDINALITY AS d(name, n)
 WHERE r.team = 'management' AND r.parent_id IS NULL
ON CONFLICT DO NOTHING;

-- India's states and union territories (the same list the website's forms use); districts and below are added by the admin
INSERT INTO org_bodies (team, parent_id, name, type, sort_order)
SELECT 'national', r.id, s.name, CASE WHEN s.name IN ('Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi',
                                                     'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry') THEN 'Union Territory' ELSE 'State' END, 0
  FROM org_bodies r,
       unnest(ARRAY['Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
                    'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
                    'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
                    'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
                    'Uttar Pradesh', 'Uttarakhand', 'West Bengal']) AS s(name)
 WHERE r.team = 'national' AND r.parent_id IS NULL
ON CONFLICT DO NOTHING;

-- ── membership categories (independent of designations) ──
CREATE TABLE IF NOT EXISTS membership_plans (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        VARCHAR(40)  NOT NULL UNIQUE,
  name        VARCHAR(80)  NOT NULL,
  fee         INTEGER      NOT NULL DEFAULT 0 CHECK (fee >= 0),  -- rupees
  description VARCHAR(1000),
  benefits    JSONB        NOT NULL DEFAULT '[]',               -- ["...", "..."]
  eligibility VARCHAR(1000),
  sort_order  INTEGER      NOT NULL DEFAULT 0,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS membership_plans_set_updated_at ON membership_plans;
CREATE TRIGGER membership_plans_set_updated_at BEFORE UPDATE ON membership_plans FOR EACH ROW EXECUTE FUNCTION set_updated_at();
INSERT INTO membership_plans (slug, name, fee, sort_order) VALUES
  ('sadasya', 'Sadasya', 0, 1), ('karyakarta', 'Karyakarta', 11000, 2), ('sanrakshak', 'Sanrakshak', 21000, 3), ('sevadar', 'Sevadar', 101000, 4)
ON CONFLICT (slug) DO NOTHING;

-- a person's current membership category (set when an application with one is approved, or by the admin)
ALTER TABLE users ADD COLUMN IF NOT EXISTS membership_plan_id UUID REFERENCES membership_plans(id) ON DELETE SET NULL;

-- ── designations ──
CREATE TABLE IF NOT EXISTS designations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                 VARCHAR(120) NOT NULL,
  teams                JSONB        NOT NULL DEFAULT '[]',   -- ["national", ...] where it may be held
  body_types           JSONB        NOT NULL DEFAULT '[]',   -- the body types it is for; [] = any
  fee                  INTEGER      NOT NULL DEFAULT 0 CHECK (fee >= 0),
  requires_approval    BOOLEAN      NOT NULL DEFAULT TRUE,
  vacancies            INTEGER CHECK (vacancies IS NULL OR vacancies >= 0), -- per body; NULL = no limit
  eligible_plans       JSONB        NOT NULL DEFAULT '[]',   -- membership plan ids required; [] = any
  responsibilities     VARCHAR(2000),
  benefits             JSONB        NOT NULL DEFAULT '[]',
  validity_months      INTEGER CHECK (validity_months IS NULL OR validity_months > 0),
  rank                 INTEGER      NOT NULL DEFAULT 100,    -- smaller = more senior, for ordering and reporting
  reports_to           UUID REFERENCES designations(id) ON DELETE SET NULL,
  required_documents   JSONB        NOT NULL DEFAULT '[]',   -- ["Photo ID", ...]
  certificate_eligible BOOLEAN      NOT NULL DEFAULT TRUE,
  is_active            BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS designations_unique_name ON designations (lower(name));
DROP TRIGGER IF EXISTS designations_set_updated_at ON designations;
CREATE TRIGGER designations_set_updated_at BEFORE UPDATE ON designations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Seeds from the brief, fees ₹0 until the admin sets them. The nine National designations are on; the longer proposed list is
-- off until the admin confirms it (they are proposals, not appointments). "Member" needs no approval; everything else does.
INSERT INTO designations (name, teams, rank, requires_approval, is_active)
SELECT d.name, d.teams::jsonb, d.rank, d.name <> 'Member', d.active
  FROM (VALUES
    -- existing leadership on the website, for the Management team
    ('Chairman', '["management"]', 1, TRUE),
    ('Mukhya Trustee', '["management"]', 2, TRUE),
    ('Trustee', '["management"]', 3, TRUE),
    ('Department Head', '["management"]', 10, TRUE),
    ('Department Coordinator', '["management"]', 20, TRUE),
    -- National team (5.2)
    ('President', '["national"]', 10, TRUE),
    ('Vice President', '["national"]', 11, TRUE),
    ('General Secretary', '["national"]', 12, TRUE),
    ('Treasurer', '["national"]', 13, TRUE),
    ('Secretary', '["national"]', 14, TRUE),
    ('Joint Secretary', '["national"]', 15, TRUE),
    ('Joint Treasurer', '["national"]', 16, TRUE),
    ('Executive Member', '["national", "management"]', 30, TRUE),
    ('Member', '["national", "international", "management"]', 50, TRUE),
    ('National Chairman', '["national"]', 1, FALSE),
    ('Working President', '["national"]', 5, FALSE),
    ('National Vice President', '["national"]', 6, FALSE),
    ('National General Secretary', '["national"]', 7, FALSE),
    ('National Joint Secretary', '["national"]', 8, FALSE),
    ('National Treasurer', '["national"]', 8, FALSE),
    ('National Spokesperson', '["national"]', 9, FALSE),
    ('National Coordinator', '["national"]', 9, FALSE),
    ('National Organizing Secretary', '["national"]', 9, FALSE),
    ('National Media & Communications Coordinator', '["national"]', 20, FALSE),
    ('National Legal Advisor', '["national"]', 20, FALSE),
    ('National IT & Digital Coordinator', '["national"]', 20, FALSE),
    ('National Seva Coordinator', '["national"]', 20, FALSE),
    ('National Youth Coordinator', '["national"]', 20, FALSE),
    ('National Women Empowerment Coordinator', '["national"]', 20, FALSE),
    ('National Cultural & Events Coordinator', '["national"]', 20, FALSE),
    ('National Executive Council Member', '["national"]', 25, FALSE),
    -- International team (5.3)
    ('International President', '["international"]', 10, TRUE),
    ('International Vice President', '["international"]', 11, TRUE),
    ('International General Secretary', '["international"]', 12, TRUE),
    ('International Secretary', '["international"]', 14, TRUE),
    ('International Treasurer', '["international"]', 13, TRUE),
    ('International Coordinator', '["international"]', 20, TRUE),
    ('Country President', '["international"]', 15, TRUE),
    ('Country Coordinator', '["international"]', 21, TRUE),
    ('International Executive Member', '["international"]', 30, TRUE),
    ('International Representative', '["international"]', 35, TRUE),
    ('Regional Coordinator', '["international"]', 25, TRUE)
  ) AS d(name, teams, rank, active)
ON CONFLICT DO NOTHING;

-- ── applications and appointments: one person, one body, one designation ──
CREATE TABLE IF NOT EXISTS team_appointments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body_id         UUID        NOT NULL REFERENCES org_bodies(id) ON DELETE RESTRICT,
  designation_id  UUID        NOT NULL REFERENCES designations(id) ON DELETE RESTRICT,
  plan_id         UUID REFERENCES membership_plans(id) ON DELETE SET NULL, -- the category chosen with it, if any
  team            VARCHAR(16) NOT NULL,
  -- pending_payment → pending_approval → approved; or rejected / withdrawn (by them) / ended (by the team, or expired)
  status          VARCHAR(20) NOT NULL DEFAULT 'pending_approval'
                  CHECK (status IN ('pending_payment', 'pending_approval', 'approved', 'rejected', 'withdrawn', 'ended')),
  is_public       BOOLEAN     NOT NULL DEFAULT TRUE,  -- shown in the public directory once approved
  -- what it cost when it was made (the fees may change later)
  plan_fee        INTEGER     NOT NULL DEFAULT 0,
  designation_fee INTEGER     NOT NULL DEFAULT 0,
  credit          INTEGER     NOT NULL DEFAULT 0,     -- verified payments counted against it
  amount_due      INTEGER     NOT NULL DEFAULT 0,
  complimentary   BOOLEAN     NOT NULL DEFAULT FALSE,
  complimentary_reason VARCHAR(500),
  source          VARCHAR(6)  NOT NULL DEFAULT 'self' CHECK (source IN ('self', 'admin')),
  bio             VARCHAR(1000),   -- shown on the directory card
  tags            JSONB       NOT NULL DEFAULT '[]',
  note            VARCHAR(1000),   -- what they wrote when applying
  admin_note      VARCHAR(1000),
  documents       JSONB       NOT NULL DEFAULT '[]', -- [{ label, url }]
  valid_until     TIMESTAMPTZ,
  decided_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at      TIMESTAMPTZ,
  history         JSONB       NOT NULL DEFAULT '[]',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS team_appointments_body_idx ON team_appointments (body_id, status);
CREATE INDEX IF NOT EXISTS team_appointments_user_idx ON team_appointments (user_id);
-- one live application or appointment per person, body and designation
CREATE UNIQUE INDEX IF NOT EXISTS team_appointments_one_live ON team_appointments (user_id, body_id, designation_id)
  WHERE status IN ('pending_payment', 'pending_approval', 'approved');
DROP TRIGGER IF EXISTS team_appointments_set_updated_at ON team_appointments;
CREATE TRIGGER team_appointments_set_updated_at BEFORE UPDATE ON team_appointments FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── payments recorded by the team (cash, UPI, cheque, ...) and, later, verified gateway payments for teams ──
CREATE TABLE IF NOT EXISTS payment_records (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  appointment_id UUID REFERENCES team_appointments(id) ON DELETE SET NULL,
  amount         INTEGER       NOT NULL CHECK (amount >= 0),  -- rupees; 0 only for a complimentary entry
  method         VARCHAR(20)   NOT NULL CHECK (method IN ('cash', 'upi', 'bank_transfer', 'card', 'cheque', 'online_gateway', 'complimentary', 'other')),
  reference      VARCHAR(120),
  proof_url      VARCHAR(1000),
  note           VARCHAR(1000),
  source         VARCHAR(8)    NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'gateway')),
  status         VARCHAR(10)   NOT NULL DEFAULT 'verified' CHECK (status IN ('verified', 'pending', 'rejected', 'refunded')),
  received_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  recorded_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK (method = 'complimentary' OR amount > 0)
);
CREATE INDEX IF NOT EXISTS payment_records_user_idx ON payment_records (user_id, created_at DESC);

-- ── the team's switches ──
INSERT INTO app_settings (key, value)
VALUES ('team_rules', '{"volunteerExempt": true, "volunteerMayHoldPaid": false, "exemptPlans": ["sadasya"], "bodyTypes": ["Country", "State", "Union Territory", "Division/Region", "District", "Tehsil", "Block", "City", "Town", "Village", "Ward", "Sector", "Society", "Locality", "Department", "Leadership", "Other"]}')
ON CONFLICT (key) DO NOTHING;
