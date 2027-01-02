-- Likes open to everyone, and an artist's own Book form with the enquiries it brings.
--   artist_likes     (from 093) a like may now come without an account: from a browser (its random id), with the
--                    address and the place it came from. A signed-in person's like keeps their account (their name).
--   booking_form     the questions an artist adds to their Book form, after name, phone, date and place
--   artist_enquiries what visitors send with an artist's Book form: shown to the artist on their profile and to the team
-- artist_id is the page's id: a registration's id (artists, dancers, musicians) or an approved role request's id.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'artist_likes' AND column_name = 'id') THEN
    ALTER TABLE artist_likes DROP CONSTRAINT IF EXISTS artist_likes_pkey;
    ALTER TABLE artist_likes ADD COLUMN id BIGSERIAL PRIMARY KEY;
  END IF;
END $$;

ALTER TABLE artist_likes ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE artist_likes ADD COLUMN IF NOT EXISTS visitor_id TEXT;
ALTER TABLE artist_likes ADD COLUMN IF NOT EXISTS ip         TEXT;
ALTER TABLE artist_likes ADD COLUMN IF NOT EXISTS city       TEXT;
ALTER TABLE artist_likes ADD COLUMN IF NOT EXISTS region     TEXT;
ALTER TABLE artist_likes ADD COLUMN IF NOT EXISTS country    TEXT;
ALTER TABLE artist_likes DROP CONSTRAINT IF EXISTS artist_likes_someone;
ALTER TABLE artist_likes ADD CONSTRAINT artist_likes_someone CHECK (user_id IS NOT NULL OR visitor_id IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS artist_likes_user_uq    ON artist_likes (artist_id, user_id)    WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS artist_likes_visitor_uq ON artist_likes (artist_id, visitor_id) WHERE visitor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS artist_likes_artist_idx ON artist_likes (artist_id);
CREATE INDEX IF NOT EXISTS artist_likes_ip_idx     ON artist_likes (artist_id, ip);

ALTER TABLE artists   ADD COLUMN IF NOT EXISTS booking_form JSONB NOT NULL DEFAULT '[]';
ALTER TABLE dancers   ADD COLUMN IF NOT EXISTS booking_form JSONB NOT NULL DEFAULT '[]';
ALTER TABLE musicians ADD COLUMN IF NOT EXISTS booking_form JSONB NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS artist_enquiries (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id    UUID        NOT NULL,
  artist_name  TEXT        NOT NULL,
  owner_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_user_id UUID        REFERENCES users(id) ON DELETE SET NULL,
  name         TEXT        NOT NULL,
  phone        TEXT        NOT NULL,
  email        TEXT,
  event_date   DATE        NOT NULL,
  place        TEXT        NOT NULL,
  answers      JSONB       NOT NULL DEFAULT '[]',
  status       TEXT        NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'seen', 'done')),
  ip           TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS artist_enquiries_owner_idx   ON artist_enquiries (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS artist_enquiries_created_idx ON artist_enquiries (created_at DESC);
