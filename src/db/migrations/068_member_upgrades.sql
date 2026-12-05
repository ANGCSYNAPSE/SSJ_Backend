-- Member levels and upgrades. Everyone who registers is a normal member. A member can ask to be upgraded to a member level
-- (National, State, District, Town, Sector, Society, Colony, Village member), pay its fee (points may pay part of it), and
-- the team approves or declines it. Only an approved upgrade changes the person's level; a declined one gives the money and
-- the points back. The levels, their order and their prices are the admin's to change (app_settings 'member_levels').

-- the level a person holds now (NULL = a normal member), set only when the team approves an upgrade
ALTER TABLE users ADD COLUMN IF NOT EXISTS member_level    VARCHAR(30);
ALTER TABLE users ADD COLUMN IF NOT EXISTS member_level_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS member_upgrades (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  level_key           VARCHAR(30)   NOT NULL,          -- national | state | district | ... (as the admin set them)
  level_name          VARCHAR(80)   NOT NULL,          -- its name when asked for (the admin may rename it later)
  from_level          VARCHAR(30),                     -- what they held when they asked (NULL = a normal member)
  area                VARCHAR(160),                    -- which state, district, village... they will serve, in their words
  note                VARCHAR(1000),                   -- what they wrote
  -- money: price = the level's price then; credit = what their current level cost (counted towards the new one);
  -- amount = price - credit (what the upgrade costs); points pay part of it; payable = what is charged in money
  price               INTEGER       NOT NULL CHECK (price >= 0),
  credit              INTEGER       NOT NULL DEFAULT 0 CHECK (credit >= 0),
  amount              INTEGER       NOT NULL CHECK (amount >= 0),
  points_redeemed     INTEGER       NOT NULL DEFAULT 0 CHECK (points_redeemed >= 0),
  points_discount     NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (points_discount >= 0),
  payable             NUMERIC(12,2) NOT NULL CHECK (payable >= 0),
  -- pending_payment → pending_approval (paid) → approved; or rejected (by the team: money and points go back) / cancelled
  status              VARCHAR(20)   NOT NULL DEFAULT 'pending_payment'
                      CHECK (status IN ('pending_payment', 'pending_approval', 'approved', 'rejected', 'cancelled')),
  pay_method          VARCHAR(20)   NOT NULL DEFAULT 'online' CHECK (pay_method IN ('online', 'offline')),
  razorpay_order_id   VARCHAR(255) UNIQUE,
  razorpay_payment_id VARCHAR(255),
  offline_reference   VARCHAR(200),                    -- an offline payment the team recorded (cash, UPI, cheque...)
  paid_at             TIMESTAMPTZ,
  refund_id           VARCHAR(255),                    -- the Razorpay refund made when it was declined
  refund_status       VARCHAR(20),                     -- pending | processed | failed | manual (money to be returned by hand)
  refunded_amount     NUMERIC(12,2) NOT NULL DEFAULT 0,
  admin_note          VARCHAR(1000),                   -- the reason given when deciding
  decided_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at          TIMESTAMPTZ,
  failure_reason      VARCHAR(500),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK (payable + points_discount = amount OR amount = 0)
);
CREATE INDEX IF NOT EXISTS member_upgrades_user_idx ON member_upgrades (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS member_upgrades_status_idx ON member_upgrades (status, created_at DESC);
-- one open request per person at a time
CREATE UNIQUE INDEX IF NOT EXISTS member_upgrades_one_open ON member_upgrades (user_id) WHERE status IN ('pending_payment', 'pending_approval');
DROP TRIGGER IF EXISTS member_upgrades_set_updated_at ON member_upgrades;
CREATE TRIGGER member_upgrades_set_updated_at BEFORE UPDATE ON member_upgrades FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- the starting levels, biggest first (the admin changes names, prices and which are open in the admin panel)
INSERT INTO app_settings (key, value)
VALUES ('member_levels', '{"levels": [
  {"key": "national", "name": "National Member", "hindi": "राष्ट्रीय सदस्य", "price": 101000, "enabled": true},
  {"key": "state",    "name": "State Member",    "hindi": "प्रदेश सदस्य",   "price": 51000,  "enabled": true},
  {"key": "district", "name": "District Member", "hindi": "जिला सदस्य",     "price": 31000,  "enabled": true},
  {"key": "town",     "name": "Town Member",     "hindi": "नगर सदस्य",      "price": 21000,  "enabled": true},
  {"key": "sector",   "name": "Sector Member",   "hindi": "सेक्टर सदस्य",    "price": 11000,  "enabled": true},
  {"key": "society",  "name": "Society Member",  "hindi": "सोसाइटी सदस्य",   "price": 5100,   "enabled": true},
  {"key": "colony",   "name": "Colony Member",   "hindi": "कॉलोनी सदस्य",    "price": 3100,   "enabled": true},
  {"key": "village",  "name": "Village Member",  "hindi": "ग्राम सदस्य",      "price": 1100,   "enabled": true}
]}')
ON CONFLICT (key) DO NOTHING;
