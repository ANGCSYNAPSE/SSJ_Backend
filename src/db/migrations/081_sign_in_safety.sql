-- Safer sign-in.
--
-- 1. sign_in_tries: how many times a password was tried for an email in the last 15 minutes. Kept here, not in the server's
--    memory, so the limit holds however many copies of the server are running. The email is kept only as a hash.
-- 2. users.two_step: an admin who has switched on the second step (a code by email) at sign-in.
-- 3. sign_in_codes: the code being waited for, as a hash; one per person and purpose ('sign_in' or 'turn_on').

CREATE TABLE IF NOT EXISTS sign_in_tries (
  key        CHAR(64)    PRIMARY KEY,
  tries      INTEGER     NOT NULL DEFAULT 1,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS sign_in_tries_started_idx ON sign_in_tries (started_at);

ALTER TABLE users ADD COLUMN IF NOT EXISTS two_step BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS sign_in_codes (
  user_id           UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose           VARCHAR(20) NOT NULL,
  id                UUID        NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  code_hash         CHAR(64)    NOT NULL,
  attempts          SMALLINT    NOT NULL DEFAULT 0,
  remember          BOOLEAN     NOT NULL DEFAULT TRUE,
  expires_at        TIMESTAMPTZ NOT NULL,
  sent_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  send_count        SMALLINT    NOT NULL DEFAULT 1,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, purpose)
);

COMMENT ON TABLE  sign_in_tries  IS 'Password tries per email (hashed) in the last 15 minutes; five, then a wait.';
COMMENT ON TABLE  sign_in_codes  IS 'Emailed codes of the admin two-step sign-in, as hashes.';
COMMENT ON COLUMN users.two_step IS 'An admin who signs in with an emailed code after the password.';
