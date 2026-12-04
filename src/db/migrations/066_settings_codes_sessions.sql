-- Admin settings, changeable referral codes, and "sign out everywhere".
--
-- 1. tokens_valid_after: a sign-in made before this moment no longer works (set by "sign out everywhere", a password change,
--    or the admin). NULL = no such moment.
-- 2. referral_code_aliases: a person may change their referral code. Their old codes keep working (links and QR codes already
--    shared still bring people to them) and can never be taken by anyone else.
-- 3. The site settings (contact details, social links, announcement, live darshan) live in app_settings under "site".

ALTER TABLE users ADD COLUMN IF NOT EXISTS tokens_valid_after TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS referral_code_aliases (
  code       VARCHAR(12) PRIMARY KEY,
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  retired_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS referral_code_aliases_user_idx ON referral_code_aliases (user_id, retired_at DESC);
