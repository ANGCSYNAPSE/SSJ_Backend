-- Admin roles and permissions. Until now every admin could do everything. An admin may now be given a role, which limits
-- them to its permissions (who may approve, record or refund money, issue certificates, send messages...).
-- An admin WITHOUT a role stays a full ("super") admin, as every admin is today: nobody loses access when this runs, and
-- only a super admin can give or change roles, or make someone an admin.

CREATE TABLE IF NOT EXISTS admin_roles (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key         VARCHAR(40)  NOT NULL UNIQUE,
  name        VARCHAR(80)  NOT NULL UNIQUE,
  description VARCHAR(300),
  -- permission keys, e.g. ["events.manage", "events.registrations"] (the list is in middleware/permissions.js)
  permissions JSONB        NOT NULL DEFAULT '[]',
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS admin_roles_set_updated_at ON admin_roles;
CREATE TRIGGER admin_roles_set_updated_at BEFORE UPDATE ON admin_roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- RESTRICT: deleting a role in use would silently turn its admins into super admins.
ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_role_id UUID REFERENCES admin_roles(id) ON DELETE RESTRICT;

INSERT INTO admin_roles (key, name, description, permissions) VALUES
  ('event_coordinator', 'Event coordinator', 'Creates events and looks after their registrations, attendance and reviews.', '["events.manage", "events.registrations"]'),
  ('team_coordinator', 'Team coordinator', 'Manages bodies, designations and categories, and approves team applications and changes.', '["teams.structure", "teams.approve"]'),
  ('accounts', 'Accounts', 'Records payments, gives discounts and waivers, refunds, and manages seva donations.', '["payments.record", "payments.refund", "donations.manage"]'),
  ('certificates_officer', 'Certificates officer', 'Issues, approves, reissues and revokes certificates, and designs them.', '["certificates.issue", "certificates.revoke", "certificates.design"]'),
  ('seva_coordinator', 'Seva coordinator', 'Runs seva activities and verifies seva.', '["seva.manage", "seva.verify"]'),
  ('registrations_reviewer', 'Registrations reviewer', 'Reviews registrations, volunteers, verification requests and enquiries.', '["registrations.review"]'),
  ('content_editor', 'Content editor', 'Edits the website: blog, gallery, ads, initiatives and listings.', '["content.manage"]'),
  ('communications', 'Communications', 'Sends notifications and announcements.', '["notifications.send"]')
ON CONFLICT (key) DO NOTHING;
