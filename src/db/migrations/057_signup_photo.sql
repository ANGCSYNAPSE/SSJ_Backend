-- A profile photo is asked for while the account is being made. It waits on the unfinished signup, and becomes the
-- account's photo when the account is created.
ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS avatar_url TEXT;
