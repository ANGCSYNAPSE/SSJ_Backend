-- Referral codes: longer, and a second one per person.
--
-- A code can now be up to 20 letters and numbers (a full name, or a mobile number), and each person may keep a second code
-- of their own beside the first (for example one with their name and one with their mobile number). Both bring people to
-- them; codes they had before keep working for them, as before.

ALTER TABLE users ALTER COLUMN referral_code TYPE VARCHAR(20);
ALTER TABLE pending_signups ALTER COLUMN referral_code TYPE VARCHAR(20);
ALTER TABLE referrals ALTER COLUMN code TYPE VARCHAR(20);
ALTER TABLE referral_code_aliases ALTER COLUMN code TYPE VARCHAR(20);

ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code_2 VARCHAR(20);
CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_2_key ON users (referral_code_2) WHERE referral_code_2 IS NOT NULL;
