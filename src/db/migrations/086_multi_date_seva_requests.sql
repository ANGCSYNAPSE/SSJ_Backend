ALTER TABLE donations ADD COLUMN IF NOT EXISTS preferred_dates JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS scheduled_dates JSONB NOT NULL DEFAULT '[]'::jsonb;

UPDATE donations
   SET preferred_dates = jsonb_build_array(preferred_date::text)
 WHERE preferred_date IS NOT NULL AND preferred_dates = '[]'::jsonb;

UPDATE donations
   SET scheduled_dates = jsonb_build_array(scheduled_date::text)
 WHERE scheduled_date IS NOT NULL AND scheduled_dates = '[]'::jsonb;
