-- The Artists page:
--   card_photos   the pictures an artist, dancer or musician picks for their card on the Artists page (swiped through there)
--   artist_likes  one like per signed-in person per artist; the most liked come first. artist_id is the page id: a
--                 registration's id (artists, dancers, musicians) or an approved role request's id.
ALTER TABLE artists   ADD COLUMN IF NOT EXISTS card_photos JSONB NOT NULL DEFAULT '[]';
ALTER TABLE dancers   ADD COLUMN IF NOT EXISTS card_photos JSONB NOT NULL DEFAULT '[]';
ALTER TABLE musicians ADD COLUMN IF NOT EXISTS card_photos JSONB NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS artist_likes (
  artist_id  UUID        NOT NULL,
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (artist_id, user_id)
);
CREATE INDEX IF NOT EXISTS artist_likes_user_idx ON artist_likes (user_id);
