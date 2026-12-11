-- The team posts (President, Secretary, ...) of people whose account is deleted.
--
-- Deleting an account takes its team_appointments and member_upgrades rows with it, so until now nothing said that a
-- deleted person had been, say, the President of Madhya Pradesh. Their posts are now copied here just before the account
-- goes, however it is deleted, for the admin's "Deleted designated members" tab.
--
-- Named 077b so that it runs before 078: that one moves accounts deleted the old way out of users, and their posts must be
-- saved first. On a database that already has 078 it simply runs next.

CREATE TABLE IF NOT EXISTS deleted_posts (
  id           UUID PRIMARY KEY,          -- the team_appointments id (for a post found in the activity log: its upgrade's id)
  user_id      UUID NOT NULL,             -- the id the person had in users, as in deleted_users
  designation  TEXT NOT NULL,
  place        TEXT,
  place_type   TEXT,                      -- State, District, ...
  place_path   TEXT,                      -- "India / Madhya Pradesh / Bhopal"
  team         TEXT,                      -- management | national | international
  status       TEXT NOT NULL,             -- approved | ended, or 'unconfirmed': approved, but not known whether its fee was paid
  since        TIMESTAMPTZ,
  valid_until  TIMESTAMPTZ,
  source       TEXT NOT NULL DEFAULT 'post' CHECK (source IN ('post', 'log')),
  data         JSONB NOT NULL DEFAULT '{}', -- { appointment, upgrade }: the rows as they were (the fee paid, the application)
  saved_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS deleted_posts_user_idx ON deleted_posts (user_id);

CREATE OR REPLACE FUNCTION save_deleted_posts() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO deleted_posts (id, user_id, designation, place, place_type, place_path, team, status, since, valid_until, data)
  SELECT a.id, a.user_id, d.name, b.name, b.type,
         (WITH RECURSIVE up (id, parent_id, name, depth) AS (
            SELECT o.id, o.parent_id, o.name::text, 0 FROM org_bodies o WHERE o.id = a.body_id
            UNION ALL
            SELECT o.id, o.parent_id, o.name::text, up.depth + 1 FROM org_bodies o JOIN up ON o.id = up.parent_id WHERE up.depth < 50
          ) SELECT string_agg(up.name, ' / ' ORDER BY up.depth DESC) FROM up),
         a.team, a.status, COALESCE(a.decided_at, a.created_at), a.valid_until,
         jsonb_build_object(
           'appointment', to_jsonb(a),
           'upgrade', (SELECT to_jsonb(m) FROM member_upgrades m
                        WHERE m.user_id = a.user_id AND a.history @> jsonb_build_array(jsonb_build_object('upgradeId', m.id::text)) LIMIT 1)
         )
    FROM team_appointments a
    JOIN designations d ON d.id = a.designation_id
    JOIN org_bodies b ON b.id = a.body_id
   WHERE a.user_id = OLD.id AND a.status IN ('approved', 'ended')
  ON CONFLICT (id) DO NOTHING;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS users_save_deleted_posts ON users;
CREATE TRIGGER users_save_deleted_posts BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION save_deleted_posts();

-- People already deleted: their posts are gone, but the activity log still says who was approved for what.
DO $$
BEGIN
  IF to_regclass('public.deleted_users') IS NULL THEN
    RETURN; -- 078 has not run here: everyone deleted so far is still in users, and the trigger above saves their posts
  END IF;

  -- posts from a member upgrade
  INSERT INTO deleted_posts (id, user_id, designation, place, place_type, place_path, team, status, since, valid_until, source, data)
  SELECT l.id, l.user_id, l.designation,
         CASE WHEN l.area IS NULL OR l.area = 'India' THEN CASE WHEN l.level IN ('management', 'international') THEN NULL ELSE 'India' END
              ELSE regexp_replace(l.area, '^.*›\s*', '') END,
         CASE l.level WHEN 'national' THEN 'Country' WHEN 'state' THEN 'State' WHEN 'district' THEN 'District' WHEN 'town' THEN 'City'
                      WHEN 'village' THEN 'Village' WHEN 'sector' THEN 'Sector' WHEN 'colony' THEN 'Locality' WHEN 'society' THEN 'Society' END,
         CASE WHEN l.level IN ('management', 'international') THEN replace(l.area, '›', '/')
              WHEN l.area IS NULL OR l.area = 'India' THEN 'India'
              ELSE 'India / ' || replace(l.area, '›', '/') END,
         CASE WHEN l.level IN ('management', 'international') THEN l.level ELSE 'national' END,
         CASE WHEN l.done THEN 'approved' ELSE 'unconfirmed' END,
         l.at, l.at + INTERVAL '12 months', 'log', jsonb_build_object('fee', l.fee)
    FROM (
      SELECT DISTINCT ON (ok.entity_id)
             ok.entity_id AS id, p.id AS user_id, ok.created_at AS at, ok.detail ->> 'fee' AS fee,
             COALESCE(ok.detail ->> 'designation', asked.detail ->> 'designation', 'Member') AS designation,
             COALESCE(ok.detail ->> 'level', asked.detail ->> 'level') AS level,
             NULLIF(asked.detail ->> 'area', '') AS area,
             ok.action = 'upgrade.approve' OR ok.detail ->> 'fee' = '0'
               OR EXISTS (SELECT 1 FROM audit_logs paid WHERE paid.entity_id = ok.entity_id AND paid.action IN ('upgrade.skip_payment', 'upgrade.record_payment')) AS done
        FROM audit_logs ok
        JOIN deleted_users p ON p.id::text = ok.detail ->> 'user'
        LEFT JOIN audit_logs asked ON asked.entity_id = ok.entity_id AND asked.action = 'upgrade.request'
       WHERE ok.action IN ('upgrade.accept', 'upgrade.approve') AND ok.entity_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM audit_logs no WHERE no.entity_id = ok.entity_id AND no.action = 'upgrade.decline')
       ORDER BY ok.entity_id, ok.created_at DESC
    ) l
   WHERE NOT EXISTS (SELECT 1 FROM deleted_posts x WHERE x.user_id = l.user_id)
  ON CONFLICT (id) DO NOTHING;

  -- people the admin registered into a team
  INSERT INTO deleted_posts (id, user_id, designation, place, status, since, source)
  SELECT DISTINCT ON (g.entity_id) g.entity_id, p.id, g.detail ->> 'designation', g.detail ->> 'body', 'approved', g.created_at, 'log'
    FROM audit_logs g JOIN deleted_users p ON p.id::text = g.detail ->> 'userId'
   WHERE g.action = 'team.appointment.register' AND g.entity_id IS NOT NULL AND g.detail ->> 'designation' IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM deleted_posts x WHERE x.user_id = p.id)
  ON CONFLICT (id) DO NOTHING;
END;
$$;
