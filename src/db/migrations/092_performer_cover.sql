-- What an artist, dancer or musician adds to their public page themselves, from "My roles" on their profile:
--   cover_photo  the wide picture across the top of the page
--   shows        their events: [{ id, name, date (YYYY-MM-DD), place, note }]; upcoming or past by the date
--   playlist     their latest songs, performances or work: [{ id, title, url }]
ALTER TABLE artists   ADD COLUMN IF NOT EXISTS cover_photo TEXT, ADD COLUMN IF NOT EXISTS shows JSONB NOT NULL DEFAULT '[]', ADD COLUMN IF NOT EXISTS playlist JSONB NOT NULL DEFAULT '[]';
ALTER TABLE dancers   ADD COLUMN IF NOT EXISTS cover_photo TEXT, ADD COLUMN IF NOT EXISTS shows JSONB NOT NULL DEFAULT '[]', ADD COLUMN IF NOT EXISTS playlist JSONB NOT NULL DEFAULT '[]';
ALTER TABLE musicians ADD COLUMN IF NOT EXISTS cover_photo TEXT, ADD COLUMN IF NOT EXISTS shows JSONB NOT NULL DEFAULT '[]', ADD COLUMN IF NOT EXISTS playlist JSONB NOT NULL DEFAULT '[]';
