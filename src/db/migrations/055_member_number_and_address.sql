-- The membership card and certificate: every account gets a membership number, in the order people joined, and may add a
-- postal address (shown on their own card; to others only if they switch contact details on).
ALTER TABLE users ADD COLUMN IF NOT EXISTS address VARCHAR(250);

CREATE SEQUENCE IF NOT EXISTS member_no_seq;
ALTER TABLE users ADD COLUMN IF NOT EXISTS member_no BIGINT;

WITH ordered AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) + COALESCE((SELECT MAX(member_no) FROM users), 0) AS n
    FROM users WHERE member_no IS NULL
)
UPDATE users u SET member_no = ordered.n FROM ordered WHERE u.id = ordered.id;

SELECT setval('member_no_seq', COALESCE((SELECT MAX(member_no) FROM users), 0) + 1, false);
ALTER TABLE users ALTER COLUMN member_no SET DEFAULT nextval('member_no_seq');
CREATE UNIQUE INDEX IF NOT EXISTS users_member_no_key ON users (member_no);
