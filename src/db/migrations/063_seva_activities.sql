-- Seva activities (phase 7): time given, not money. The team announces a seva activity (a langar, a water stall, a cleaning
-- drive...) and people join it; or someone reports seva they did on their own. Either way the team verifies it, and only a
-- verified seva earns its points (in the same points ledger as referrals) and a Seva Participation certificate.
-- Nothing is deleted: a seva turned down or undone keeps its record, with who decided and why.

CREATE TABLE IF NOT EXISTS seva_activities (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title              VARCHAR(200) NOT NULL,
  category           VARCHAR(60)  NOT NULL DEFAULT 'other', -- the seva's kind: annadan, gaushala, pani-ki-pyau, ... or other
  description        TEXT,
  location           VARCHAR(255),
  city               VARCHAR(100),
  starts_at          TIMESTAMPTZ  NOT NULL,
  ends_at            TIMESTAMPTZ,
  capacity           INTEGER CHECK (capacity IS NULL OR capacity > 0), -- NULL: no limit
  points             INTEGER      NOT NULL DEFAULT 0 CHECK (points >= 0), -- earned when verified
  gives_certificate  BOOLEAN      NOT NULL DEFAULT TRUE,
  image_url          TEXT,
  contact            VARCHAR(160),
  status             VARCHAR(10)  NOT NULL DEFAULT 'open' CHECK (status IN ('draft', 'open', 'closed', 'cancelled')),
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CHECK (ends_at IS NULL OR ends_at >= starts_at)
);
CREATE INDEX IF NOT EXISTS seva_activities_starts_idx ON seva_activities (status, starts_at DESC);
DROP TRIGGER IF EXISTS seva_activities_set_updated_at ON seva_activities;
CREATE TRIGGER seva_activities_set_updated_at BEFORE UPDATE ON seva_activities FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS seva_participations (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  activity_id     UUID REFERENCES seva_activities(id) ON DELETE SET NULL, -- NULL: seva the person reported themselves
  -- what was done (copied from the activity when joined, so it stays even if the activity changes)
  title           VARCHAR(200) NOT NULL,
  category        VARCHAR(60)  NOT NULL DEFAULT 'other',
  location        VARCHAR(255),
  seva_date       DATE         NOT NULL,
  hours           NUMERIC(5, 1) CHECK (hours IS NULL OR (hours > 0 AND hours <= 240)),
  description     VARCHAR(2000),
  photos          JSONB        NOT NULL DEFAULT '[]',
  -- joined (signed up, not done yet) → verified | not_verified; reported (done, waiting) → verified | not_verified;
  -- cancelled (by the person, before it was verified); a verified one can be undone by the team (→ not_verified)
  status          VARCHAR(12)  NOT NULL CHECK (status IN ('joined', 'reported', 'verified', 'not_verified', 'cancelled')),
  points          INTEGER      NOT NULL DEFAULT 0 CHECK (points >= 0), -- credited while verified
  certificate_id  UUID REFERENCES certificates(id) ON DELETE SET NULL,
  admin_note      VARCHAR(500),
  verified_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  verified_at     TIMESTAMPTZ,
  history         JSONB        NOT NULL DEFAULT '[]',
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS seva_participations_user_idx ON seva_participations (user_id, seva_date DESC);
CREATE INDEX IF NOT EXISTS seva_participations_status_idx ON seva_participations (status, created_at DESC);
-- one place per person per activity (a cancelled one can join again)
CREATE UNIQUE INDEX IF NOT EXISTS seva_participations_once ON seva_participations (activity_id, user_id) WHERE activity_id IS NOT NULL AND status <> 'cancelled';
DROP TRIGGER IF EXISTS seva_participations_set_updated_at ON seva_participations;
CREATE TRIGGER seva_participations_set_updated_at BEFORE UPDATE ON seva_participations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The points ledger now also holds seva points: kind 'seva', one row per verified seva ("seva:<participation id>").
COMMENT ON COLUMN referral_ledger.kind IS 'welcome | referral | milestone | adjustment | seva';
