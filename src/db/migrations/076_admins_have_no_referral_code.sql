-- Admin accounts are for the admin panel only and are not part of the website or the referral tree, so they have no
-- referral code. Their codes are removed now (both slots, and the old codes kept for them), and the trigger below keeps it
-- so: an account made an admin loses its codes, and an admin who becomes an ordinary account again gets a fresh code.

UPDATE users SET referral_code = NULL, referral_code_2 = NULL WHERE role = 'admin';
DELETE FROM referral_code_aliases a USING users u WHERE u.id = a.user_id AND u.role = 'admin';

CREATE OR REPLACE FUNCTION users_admin_referral_codes() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.role = 'admin' THEN
    NEW.referral_code := NULL;
    NEW.referral_code_2 := NULL;
  ELSIF NEW.referral_code IS NULL THEN
    NEW.referral_code := new_referral_code();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_admin_referral_codes ON users;
CREATE TRIGGER users_admin_referral_codes
  BEFORE INSERT OR UPDATE OF role, referral_code, referral_code_2 ON users
  FOR EACH ROW EXECUTE FUNCTION users_admin_referral_codes();
