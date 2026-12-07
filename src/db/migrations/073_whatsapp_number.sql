-- WhatsApp: on the account's mobile number (the default), or on another number given here.
-- (Also in 071 for databases that had not run it yet; IF NOT EXISTS keeps this safe either way.)
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_same BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp TEXT CHECK (whatsapp IS NULL OR whatsapp ~ '^[0-9]{10}$');
