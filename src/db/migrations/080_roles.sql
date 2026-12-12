-- The roles an account can have, in a table of their own, and "Devotee" in place of "member".
--
-- Until now a role was one of four words fixed inside the database: member, artist, temple_admin, admin. "member" was what
-- every ordinary person had, and the website calls that person a Devotee, so the two names meant the same thing. "artist"
-- and "temple_admin" opened nothing: an artist or a temple is known by their registration, which has its own table. So:
--
--   devotee  everyone on the website. They count as a Devotee once the registration fee is paid; their art, their posts in the
--            teams and volunteering are tags, kept in their own tables
--   admin    the team, in the admin panel (what each admin may do is in admin_roles)
--
-- users.role now points at this table, so an account can never hold a role that is not listed here.

CREATE TABLE IF NOT EXISTS roles (
  key         VARCHAR(40)  PRIMARY KEY,
  name        VARCHAR(80)  NOT NULL UNIQUE,
  name_hi     VARCHAR(80),
  description TEXT,
  is_default  BOOLEAN      NOT NULL DEFAULT FALSE,  -- what a new account gets
  sort_order  SMALLINT     NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS roles_one_default ON roles (is_default) WHERE is_default;
DROP TRIGGER IF EXISTS roles_set_updated_at ON roles;
CREATE TRIGGER roles_set_updated_at BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO roles (key, name, name_hi, description, is_default, sort_order) VALUES
  ('devotee', 'Devotee', 'भक्त',    'The base role of everyone on the website; a Devotee in full once the registration fee is paid. Art (singer, musician, dancer), team posts and volunteering are tags, not roles.', TRUE,  1),
  ('admin',   'Admin',   'एडमिन', 'The team, in the admin panel. What each admin may do is set by their admin role.',                    FALSE, 2)
ON CONFLICT (key) DO NOTHING;

-- an account that had "artist" or "temple_admin" becomes a devotee; which one it had is noted in the activity log
INSERT INTO audit_logs (action, entity, entity_id, detail)
SELECT 'user.role_renamed', 'user', id, jsonb_build_object('from', role::text, 'to', 'devotee')
  FROM users WHERE role::text IN ('artist', 'temple_admin');

-- a column that a trigger watches cannot change its type, so this trigger (migration 076) steps aside for a moment
DROP TRIGGER IF EXISTS users_admin_referral_codes ON users;

ALTER TABLE users ALTER COLUMN role DROP DEFAULT;
ALTER TABLE users ALTER COLUMN role TYPE VARCHAR(40) USING (CASE role::text WHEN 'admin' THEN 'admin' ELSE 'devotee' END);
ALTER TABLE users ALTER COLUMN role SET DEFAULT 'devotee';
ALTER TABLE users ADD CONSTRAINT users_role_fkey FOREIGN KEY (role) REFERENCES roles (key) ON UPDATE CASCADE ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS users_role_idx ON users (role);

CREATE TRIGGER users_admin_referral_codes
  BEFORE INSERT OR UPDATE OF role, referral_code, referral_code_2 ON users
  FOR EACH ROW EXECUTE FUNCTION users_admin_referral_codes();

DROP TYPE IF EXISTS user_role;

-- the accounts already deleted
UPDATE deleted_users
   SET role = 'devotee', data = data || jsonb_build_object('role', 'devotee')
 WHERE role IN ('member', 'artist', 'temple_admin');

-- an event told to "members" was told to those who have paid: the same people, by a name that fits
UPDATE events SET audience = REPLACE(audience::text, '"members"', '"paid_devotees"')::jsonb
 WHERE audience::text LIKE '%"members"%';

COMMENT ON TABLE  roles           IS 'The roles an account can have (users.role): devotee and admin.';
COMMENT ON TABLE  admin_roles     IS 'What an admin with a limited role may do (users.admin_role_id). Not the account''s role, which is in roles.';
COMMENT ON COLUMN users.is_member IS 'Old: ticked "become a member" at sign up, so the account opens in full even when it is a volunteer''s. Not a role, and not sent by the API.';
