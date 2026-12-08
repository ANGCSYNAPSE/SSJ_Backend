-- A WhatsApp number of its own (not the mobile number) can now be verified with a code, like the mobile number.
-- The number verified is kept, so changing the WhatsApp number later simply makes it unverified again.
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_verified_number TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_verified_at TIMESTAMPTZ;

-- one live code per person per channel (mobile, whatsapp)
ALTER TABLE mobile_otps ADD COLUMN IF NOT EXISTS channel VARCHAR(10) NOT NULL DEFAULT 'mobile' CHECK (channel IN ('mobile', 'whatsapp'));
ALTER TABLE mobile_otps DROP CONSTRAINT IF EXISTS mobile_otps_pkey;
ALTER TABLE mobile_otps ADD PRIMARY KEY (user_id, channel);
