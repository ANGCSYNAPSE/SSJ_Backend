-- The registration fee is paid in one go: Rs 1100, with no smaller first payment (the Rs 501 option is gone).
UPDATE app_settings
   SET value = jsonb_set(value, '{minimum}', value -> 'total'), updated_at = NOW()
 WHERE key = 'registration_fee' AND (value ->> 'minimum')::int < (value ->> 'total')::int;

-- Optional personal and family details a person may add to their profile: date of birth, wedding anniversary, gender,
-- occupation, their husband or wife, and their children. Used for wishes on the day and to see how full a profile is.
ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS anniversary DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IN ('male', 'female', 'other'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS occupation TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS marital_status TEXT CHECK (marital_status IN ('single', 'married', 'widowed', 'other'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS spouse JSONB;
ALTER TABLE users ADD COLUMN IF NOT EXISTS children JSONB NOT NULL DEFAULT '[]'::jsonb;
-- WhatsApp: on the account's mobile number (the default), or on another number given here.
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_same BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp TEXT CHECK (whatsapp IS NULL OR whatsapp ~ '^[0-9]{10}$');
-- Which side of the profile card the photo sits on.
ALTER TABLE users ADD COLUMN IF NOT EXISTS card_layout TEXT NOT NULL DEFAULT 'left' CHECK (card_layout IN ('left', 'right'));
