-- Patrons & Advisory Board: a fourth team for the Foundation's honorary posts, shown on the website's Our Team page as its
-- own sections. The team appoints people to it from the admin (Teams → Register a person); nobody pays a fee for it.
--
--   Patrons & Advisory Board (the team's root)
--     ├─ Chief Patron     → designation "Chief Patron"
--     ├─ Patron           → designation "Patron"
--     └─ Advisory Board   → designation "Advisory Board Member"
--
-- Each body's type is its own name, so each designation is offered only at its own body.

ALTER TABLE org_bodies DROP CONSTRAINT IF EXISTS org_bodies_team_check;
ALTER TABLE org_bodies ADD CONSTRAINT org_bodies_team_check CHECK (team IN ('management', 'national', 'international', 'patrons'));

INSERT INTO org_bodies (team, name, type, sort_order) VALUES ('patrons', 'Patrons & Advisory Board', 'Patrons', 0)
ON CONFLICT DO NOTHING;

INSERT INTO org_bodies (team, parent_id, name, type, sort_order)
SELECT 'patrons', r.id, b.name, b.name, b.n
  FROM org_bodies r, (VALUES ('Chief Patron', 1), ('Patron', 2), ('Advisory Board', 3)) AS b(name, n)
 WHERE r.team = 'patrons' AND r.parent_id IS NULL
ON CONFLICT DO NOTHING;

INSERT INTO designations (name, teams, body_types, rank, fee, requires_approval, responsibilities, is_active)
VALUES
  ('Chief Patron', '["patrons"]', '["Chief Patron"]', 1, 0, TRUE, 'Guides and supports the Foundation at the highest level.', TRUE),
  ('Patron', '["patrons"]', '["Patron"]', 2, 0, TRUE, 'Stands with the Foundation and supports its seva.', TRUE),
  ('Advisory Board Member', '["patrons"]', '["Advisory Board"]', 3, 0, TRUE, 'Shares experience and advises the team.', TRUE)
ON CONFLICT ((lower(name))) DO UPDATE SET teams = EXCLUDED.teams, body_types = EXCLUDED.body_types;
