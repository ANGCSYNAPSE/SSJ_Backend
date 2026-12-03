-- Referrals become a network: whoever referred someone's referrer (and so on up the chain) can earn too, every point given or
-- taken is a row in a ledger, and growing a network past set sizes is a milestone. The `referrals` table stays the tree itself:
-- each person's one referrer.
-- Nothing here changes a balance anybody can see today: the ledger starts with exactly the points already given.

-- ── the rules, changeable by the admin (they apply to new referrals; the ledger keeps what each row gave) ──
-- joinerPoints: the new person. levelPoints[0]: whoever owns the code (level 1); levelPoints[1]: their referrer (level 2); ...
-- deeperPoints: every level after the list. milestoneBasis: "network" (everyone below, at any depth) or "direct".
INSERT INTO app_settings (key, value)
VALUES ('referral_rules', '{"joinerPoints": 100, "levelPoints": [50, 10], "deeperPoints": 0, "milestoneBasis": "network"}')
ON CONFLICT (key) DO NOTHING;

-- ── every credit and debit of points ──
CREATE TABLE IF NOT EXISTS referral_ledger (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- whose points
  kind            VARCHAR(12) NOT NULL,   -- welcome | referral | milestone | adjustment
  level           INTEGER,                -- referral: 1 = their own code, 2 = one step below, ...
  points          INTEGER     NOT NULL,   -- negative only for an adjustment
  related_user_id UUID REFERENCES users(id) ON DELETE SET NULL, -- the person who joined (welcome, referral)
  source_user_id  UUID REFERENCES users(id) ON DELETE SET NULL, -- referral: whose code was used
  milestone_id    UUID,
  reason          VARCHAR(500) NOT NULL,
  status          VARCHAR(10) NOT NULL DEFAULT 'credited', -- credited | reversed
  -- one row per thing that earns: "welcome:<user>", "referral:<new user>:<level>", "milestone:<user>:<milestone>", "adjust:<id>"
  credit_key      VARCHAR(120) NOT NULL UNIQUE,
  admin_id        UUID REFERENCES users(id) ON DELETE SET NULL,
  reversed_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  reversed_at     TIMESTAMPTZ,
  reversed_reason VARCHAR(500),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (points <> 0),
  CHECK (kind = 'adjustment' OR points > 0)
);
CREATE INDEX IF NOT EXISTS referral_ledger_user_idx ON referral_ledger (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS referral_ledger_related_idx ON referral_ledger (related_user_id);

-- The points already given, as they were given (the row in `referrals` keeps both numbers).
INSERT INTO referral_ledger (user_id, kind, level, points, related_user_id, source_user_id, reason, credit_key, created_at)
SELECT r.referrer_id, 'referral', 1, r.points, r.referred_user_id, r.referrer_id, 'Joined with your referral code', 'referral:' || r.referred_user_id || ':1', r.created_at
  FROM referrals r WHERE r.points > 0
ON CONFLICT (credit_key) DO NOTHING;
INSERT INTO referral_ledger (user_id, kind, points, related_user_id, source_user_id, reason, credit_key, created_at)
SELECT r.referred_user_id, 'welcome', r.referred_points, r.referred_user_id, r.referrer_id, 'Welcome points for joining with a referral code', 'welcome:' || r.referred_user_id, r.created_at
  FROM referrals r WHERE r.referred_points > 0
ON CONFLICT (credit_key) DO NOTHING;

-- ── network sizes that are milestones (the targets management gave; names, points and benefits are the admin's to set) ──
CREATE TABLE IF NOT EXISTS referral_milestones (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  level      INTEGER      NOT NULL UNIQUE CHECK (level > 0),
  name       VARCHAR(80)  NOT NULL,
  target     INTEGER      NOT NULL CHECK (target > 0),  -- people needed
  points     INTEGER      NOT NULL DEFAULT 0 CHECK (points >= 0),
  benefits   VARCHAR(1000),
  is_active  BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS referral_milestones_set_updated_at ON referral_milestones;
CREATE TRIGGER referral_milestones_set_updated_at BEFORE UPDATE ON referral_milestones FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO referral_milestones (level, name, target)
SELECT l, 'Level ' || l, t
  FROM unnest(ARRAY[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
              ARRAY[1, 5, 10, 25, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1500, 2000, 2500, 5000, 10000]) AS m(l, t)
ON CONFLICT (level) DO NOTHING;

-- ── who reached which milestone, and when (kept even if the network later shrinks) ──
CREATE TABLE IF NOT EXISTS referral_achievements (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  milestone_id UUID        NOT NULL REFERENCES referral_milestones(id) ON DELETE CASCADE,
  network_size INTEGER     NOT NULL,  -- how many they had when they reached it
  achieved_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, milestone_id)
);
