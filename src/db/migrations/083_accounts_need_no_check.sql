-- Accounts need no admin check any more: the team approves only roles added from "Upgrade profile" and requests to join a
-- team (on the Verification page). Every account counts as verified, and new ones are verified when they are made.

ALTER TABLE users ALTER COLUMN is_verified SET DEFAULT TRUE;

UPDATE users SET is_verified = TRUE, verified_at = COALESCE(verified_at, created_at)
 WHERE is_verified = FALSE AND deleted_at IS NULL;
