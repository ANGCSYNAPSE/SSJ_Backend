-- Events become a full programme: draft / published / cancelled, a registration window, who it is for, volunteers and artists
-- it needs, and registrations made by accounts (join, cancel, approval, attendance). Reviews and certificates follow an event.
-- Nothing here deletes: an event that has ended keeps its registrations, reviews and certificates.

-- ── events ──
ALTER TABLE events ADD COLUMN IF NOT EXISTS status                 VARCHAR(12) NOT NULL DEFAULT 'draft'; -- draft | published | cancelled
UPDATE events SET status = 'published' WHERE is_published = TRUE AND status = 'draft';
ALTER TABLE events ADD COLUMN IF NOT EXISTS publish_at             TIMESTAMPTZ;  -- published, but shown from this moment
ALTER TABLE events ADD COLUMN IF NOT EXISTS state                  VARCHAR(80);
ALTER TABLE events ADD COLUMN IF NOT EXISTS city                   VARCHAR(80);
ALTER TABLE events ADD COLUMN IF NOT EXISTS area                   VARCHAR(120);
ALTER TABLE events ADD COLUMN IF NOT EXISTS registration_opens_at  TIMESTAMPTZ;
ALTER TABLE events ADD COLUMN IF NOT EXISTS registration_closes_at TIMESTAMPTZ;
ALTER TABLE events ADD COLUMN IF NOT EXISTS instructions           TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS eligibility            TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS volunteers_needed      INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN IF NOT EXISTS artists_needed         INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN IF NOT EXISTS allow_attendees        BOOLEAN NOT NULL DEFAULT TRUE;  -- devotees may join to attend
ALTER TABLE events ADD COLUMN IF NOT EXISTS audience               JSONB   NOT NULL DEFAULT '["all"]'; -- who is told when it is published: all | members | volunteers | artists
ALTER TABLE events ADD COLUMN IF NOT EXISTS audience_users         JSONB   NOT NULL DEFAULT '[]';      -- and these people by name
ALTER TABLE events ADD COLUMN IF NOT EXISTS approval_mode          VARCHAR(8)  NOT NULL DEFAULT 'manual'; -- manual | auto (attendees)
ALTER TABLE events ADD COLUMN IF NOT EXISTS gallery                JSONB   NOT NULL DEFAULT '[]';
ALTER TABLE events ADD COLUMN IF NOT EXISTS custom_fields          JSONB   NOT NULL DEFAULT '[]';    -- [{ label, value }]
ALTER TABLE events ADD COLUMN IF NOT EXISTS certificate_rule       VARCHAR(12) NOT NULL DEFAULT 'none'; -- none | enrolled | participated | attended | completed
ALTER TABLE events ADD COLUMN IF NOT EXISTS reviews_enabled        BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE events ADD COLUMN IF NOT EXISTS cancel_reason          TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS cancelled_at           TIMESTAMPTZ;
ALTER TABLE events ADD COLUMN IF NOT EXISTS announced_at           TIMESTAMPTZ;  -- when its audience was told (once)
-- Events already published before this change are not announced again.
UPDATE events SET announced_at = COALESCE(updated_at, NOW()) WHERE status = 'published' AND announced_at IS NULL;

CREATE INDEX IF NOT EXISTS events_status_start_idx ON events (status, start_date);

-- ── who joined an event: one row per person and event, its story kept in `history` ──
CREATE TABLE IF NOT EXISTS event_registrations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id         UUID        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id          UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role             VARCHAR(10) NOT NULL DEFAULT 'attendee', -- attendee | volunteer | artist
  status           VARCHAR(10) NOT NULL DEFAULT 'pending',  -- pending | approved | rejected | cancelled
  attendance       VARCHAR(8)  NOT NULL DEFAULT 'unknown',  -- unknown | present | absent
  note             VARCHAR(500),   -- what the person wrote when joining
  performance_type VARCHAR(120),   -- an artist: what they would perform
  admin_note       VARCHAR(500),
  decided_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at       TIMESTAMPTZ,
  cancelled_by     VARCHAR(6),     -- user | admin
  cancelled_at     TIMESTAMPTZ,
  history          JSONB       NOT NULL DEFAULT '[]',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS event_registrations_user_idx ON event_registrations (user_id);
CREATE INDEX IF NOT EXISTS event_registrations_event_role_idx ON event_registrations (event_id, role, status);
DROP TRIGGER IF EXISTS event_registrations_set_updated_at ON event_registrations;
CREATE TRIGGER event_registrations_set_updated_at BEFORE UPDATE ON event_registrations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── reviews, one per person and event, shown once the team publishes them ──
CREATE TABLE IF NOT EXISTS event_reviews (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id   UUID        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating     SMALLINT    NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body       VARCHAR(2000),
  images     JSONB       NOT NULL DEFAULT '[]',
  status     VARCHAR(10) NOT NULL DEFAULT 'pending', -- pending | published | hidden
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, user_id)
);
DROP TRIGGER IF EXISTS event_reviews_set_updated_at ON event_reviews;
CREATE TRIGGER event_reviews_set_updated_at BEFORE UPDATE ON event_reviews FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── certificates issued to a person (events now; teams, seva and others later) ──
CREATE TABLE IF NOT EXISTS certificates (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  number          VARCHAR(24) NOT NULL UNIQUE,
  user_id         UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind            VARCHAR(40) NOT NULL,  -- event_enrollment | event_participation | ...
  event_id        UUID REFERENCES events(id) ON DELETE SET NULL,
  registration_id UUID REFERENCES event_registrations(id) ON DELETE SET NULL,
  title           VARCHAR(255) NOT NULL, -- what it is for (the event's name)
  detail          JSONB       NOT NULL DEFAULT '{}',
  status          VARCHAR(10) NOT NULL DEFAULT 'issued', -- issued | revoked
  issued_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  issued_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  revoked_at      TIMESTAMPTZ,
  revoke_reason   VARCHAR(500)
);
CREATE INDEX IF NOT EXISTS certificates_user_idx ON certificates (user_id);
-- one live certificate of a kind per person and event
CREATE UNIQUE INDEX IF NOT EXISTS certificates_one_per_event ON certificates (user_id, kind, event_id) WHERE status = 'issued' AND event_id IS NOT NULL;

-- ── what an admin did, for the record ──
CREATE TABLE IF NOT EXISTS audit_logs (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id   UUID REFERENCES users(id) ON DELETE SET NULL,
  action     VARCHAR(60) NOT NULL,
  entity     VARCHAR(40) NOT NULL,
  entity_id  UUID,
  detail     JSONB       NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS audit_logs_entity_idx ON audit_logs (entity, entity_id);

-- ── a notification can carry what its buttons act on: { type: "event_invite", eventId, slug } ──
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS data JSONB;
