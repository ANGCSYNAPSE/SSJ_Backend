-- Deleting a user now takes them out of the users table. Before, "delete" only stamped users.deleted_at and the row stayed.
--
-- The person's details (everything but the password) are kept in deleted_users, which the admin's "Deleted users" tab
-- lists. Their account, team posts, notifications, sign-ins and the like go with the users row.
--
-- Money is kept: payments, registration payments, payment allocations, donations and points ledger rows stay as they are,
-- with the same user id, which now points into deleted_users instead of users. That is why those columns lose their
-- foreign key to users below.
--
-- People the deleted user referred move up a level: they are attached to the deleted user's own referrer, so their chain
-- stays whole. If the deleted user had no referrer, the people under them have none either, and the main account heads
-- their chain, as it does for anyone who joined without a code.

CREATE TABLE IF NOT EXISTS deleted_users (
  id          UUID PRIMARY KEY,                 -- the id the person had in users (payments etc. still carry it)
  full_name   TEXT NOT NULL,
  email       TEXT,
  mobile      TEXT,
  role        TEXT,
  member_no   TEXT,
  referred_by UUID,                             -- who had referred them (their place in the chain)
  data        JSONB NOT NULL,                   -- the whole users row as it was, without the password
  joined_at   TIMESTAMPTZ,
  deleted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_by  UUID REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS deleted_users_deleted_at_idx ON deleted_users (deleted_at DESC);

-- money and points records outlive the account
ALTER TABLE payment_records       DROP CONSTRAINT IF EXISTS payment_records_user_id_fkey;
ALTER TABLE payment_allocations   DROP CONSTRAINT IF EXISTS payment_allocations_user_id_fkey;
ALTER TABLE registration_payments DROP CONSTRAINT IF EXISTS registration_payments_user_id_fkey;
ALTER TABLE donations             DROP CONSTRAINT IF EXISTS donations_user_id_fkey;
ALTER TABLE referral_ledger       DROP CONSTRAINT IF EXISTS referral_ledger_user_id_fkey;
ALTER TABLE referral_ledger       DROP CONSTRAINT IF EXISTS referral_ledger_related_user_id_fkey;
ALTER TABLE referral_ledger       DROP CONSTRAINT IF EXISTS referral_ledger_source_user_id_fkey;

-- Moves one user to deleted_users and removes them from users. Returns FALSE when there is no such user.
CREATE OR REPLACE FUNCTION archive_user(p_id UUID, p_by UUID) RETURNS BOOLEAN
LANGUAGE plpgsql AS $$
DECLARE
  u  users%ROWTYPE;
  up UUID;
BEGIN
  SELECT * INTO u FROM users WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  SELECT referrer_id INTO up FROM referrals WHERE referred_user_id = p_id;

  -- the people they referred move up to their referrer; with none, those people head their own chains (under the main account)
  IF up IS NOT NULL THEN
    UPDATE referrals SET referrer_id = up WHERE referrer_id = p_id;
  ELSE
    DELETE FROM referrals WHERE referrer_id = p_id;
  END IF;

  INSERT INTO deleted_users (id, full_name, email, mobile, role, member_no, referred_by, data, joined_at, deleted_at, deleted_by)
  VALUES (u.id, u.full_name, u.email, u.mobile, u.role, u.member_no, up, to_jsonb(u) - 'password_hash', u.created_at,
          COALESCE(u.deleted_at, NOW()), p_by)
  ON CONFLICT (id) DO NOTHING;

  DELETE FROM users WHERE id = p_id;
  RETURN TRUE;
END;
$$;

-- the accounts deleted the old way (still in users with deleted_at set) move over now
SELECT archive_user(id, NULL) FROM users WHERE deleted_at IS NOT NULL ORDER BY deleted_at;
