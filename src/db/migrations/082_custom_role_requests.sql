-- A role that is not in the list (Artist, Temple, Dharamshala...): the person names it in "Upgrade profile" and says what
-- they do, and the team approves or declines it on the admin's Verification page. One request waits at a time per person.

CREATE TABLE IF NOT EXISTS custom_role_requests (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        VARCHAR(80)   NOT NULL,
  about       VARCHAR(1000),
  status      VARCHAR(20)   NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  admin_note  VARCHAR(500),
  decided_by  UUID          REFERENCES users(id) ON DELETE SET NULL,
  decided_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS custom_role_requests_user_idx ON custom_role_requests (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS custom_role_requests_status_idx ON custom_role_requests (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS custom_role_requests_one_waiting ON custom_role_requests (user_id) WHERE status = 'pending';
