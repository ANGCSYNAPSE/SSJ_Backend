-- Refer and earn. Every account has its own referral code; when a new person finishes registering with that code, both
-- earn points: the new person 100, the code's owner 50. Also: a person may choose to show their phone and email on their
-- digital card.

-- A short code that cannot be misread (no 0/O, 1/I/L), always starting "SJ".
CREATE OR REPLACE FUNCTION new_referral_code() RETURNS VARCHAR AS $$
DECLARE
  alphabet CONSTANT TEXT := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  candidate TEXT;
BEGIN
  LOOP
    SELECT 'SJ' || string_agg(substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1), '')
      INTO candidate FROM generate_series(1, 6);
    EXIT WHEN NOT EXISTS (SELECT 1 FROM users WHERE referral_code = candidate);
  END LOOP;
  RETURN candidate;
END;
$$ LANGUAGE plpgsql VOLATILE;

ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(12);
-- Existing accounts get a code now; every new account gets one by itself, however it is created.
UPDATE users SET referral_code = new_referral_code() WHERE referral_code IS NULL;
ALTER TABLE users ALTER COLUMN referral_code SET DEFAULT new_referral_code();
CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_key ON users (referral_code);

-- The code a person typed while registering, kept until their account is made.
ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS referral_code VARCHAR(12);

-- One row per successful referral. A person can be referred only once, and never by themselves.
CREATE TABLE IF NOT EXISTS referrals (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  referred_user_id UUID        NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  code             VARCHAR(12) NOT NULL,
  points           INTEGER     NOT NULL CHECK (points >= 0),              -- earned by the code's owner
  referred_points  INTEGER     NOT NULL DEFAULT 0 CHECK (referred_points >= 0), -- earned by the new person
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (referrer_id <> referred_user_id)
);
CREATE INDEX IF NOT EXISTS referrals_referrer_idx ON referrals (referrer_id, created_at DESC);

ALTER TABLE users ADD COLUMN IF NOT EXISTS card_show_contact BOOLEAN NOT NULL DEFAULT FALSE;
