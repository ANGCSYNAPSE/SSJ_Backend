-- The points wallet: the referral ledger becomes the one wallet for every point a person earns or spends.
--
-- New kinds in referral_ledger:
--   bonus       +  extra points for joining with a referral code ("bonus:<user>")
--   promotion   +  points from a campaign or special activity
--   redemption  -  points spent for a discount on a payment ("redeem:<service>:<order>")
--   refund      +  spent points given back when that payment is cancelled or refunded ("refund:<service>:<order>:<n>")
-- New statuses: reserved (held for a payment that is not finished yet) and released (that payment failed or expired).
-- Only 'credited' rows count towards the balance; 'reserved' rows are taken off what is available until they settle.

-- a redemption is the one kind besides an adjustment that takes points away
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'referral_ledger'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%adjustment%'
  LOOP
    EXECUTE format('ALTER TABLE referral_ledger DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE referral_ledger DROP CONSTRAINT IF EXISTS referral_ledger_sign_check;
ALTER TABLE referral_ledger DROP CONSTRAINT IF EXISTS referral_ledger_redemption_negative;
ALTER TABLE referral_ledger ADD CONSTRAINT referral_ledger_sign_check
  CHECK (kind IN ('adjustment', 'redemption') OR points > 0);
ALTER TABLE referral_ledger ADD CONSTRAINT referral_ledger_redemption_negative
  CHECK (kind <> 'redemption' OR points < 0);

ALTER TABLE referral_ledger ADD COLUMN IF NOT EXISTS order_service   VARCHAR(30);    -- seva | registration | ...
ALTER TABLE referral_ledger ADD COLUMN IF NOT EXISTS order_id        VARCHAR(255);   -- the payment's Razorpay order id
ALTER TABLE referral_ledger ADD COLUMN IF NOT EXISTS discount_rupees NUMERIC(12, 2); -- what the points were worth on that payment
ALTER TABLE referral_ledger ADD COLUMN IF NOT EXISTS expires_at      TIMESTAMPTZ;    -- a reservation lets go of its points after this
ALTER TABLE referral_ledger ADD COLUMN IF NOT EXISTS settled_at      TIMESTAMPTZ;    -- when a reservation was confirmed or released

COMMENT ON COLUMN referral_ledger.kind IS 'welcome | bonus | referral | network | milestone | seva | promotion | adjustment | redemption | refund';
COMMENT ON COLUMN referral_ledger.status IS 'credited | reversed | reserved | released';

-- one live redemption per payment: the same order can never spend points twice
CREATE UNIQUE INDEX IF NOT EXISTS referral_ledger_one_redemption_per_order
  ON referral_ledger (order_service, order_id) WHERE kind = 'redemption' AND status IN ('reserved', 'credited');
CREATE INDEX IF NOT EXISTS referral_ledger_order_idx ON referral_ledger (order_service, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS referral_ledger_reserved_idx ON referral_ledger (user_id) WHERE status = 'reserved';
CREATE INDEX IF NOT EXISTS referral_ledger_kind_day_idx ON referral_ledger (kind, created_at);

-- what each payment used: the price before points, the points, their value, and what was actually charged
ALTER TABLE donations ADD COLUMN IF NOT EXISTS original_amount  NUMERIC(12, 2);            -- the seva's price before points (NULL = no points)
ALTER TABLE donations ADD COLUMN IF NOT EXISTS points_redeemed  INTEGER       NOT NULL DEFAULT 0;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS points_discount  NUMERIC(12, 2) NOT NULL DEFAULT 0;
COMMENT ON COLUMN donations.amount_in_rupees IS 'What was charged (after any points discount)';

ALTER TABLE registration_payments ADD COLUMN IF NOT EXISTS points_redeemed   INTEGER        NOT NULL DEFAULT 0;
ALTER TABLE registration_payments ADD COLUMN IF NOT EXISTS points_discount   NUMERIC(12, 2) NOT NULL DEFAULT 0;
ALTER TABLE registration_payments ADD COLUMN IF NOT EXISTS payable_in_rupees NUMERIC(12, 2);  -- what was charged; NULL = the whole amount
COMMENT ON COLUMN registration_payments.amount_in_rupees IS 'What counts towards the fee (points discount included); payable_in_rupees is what was charged';
ALTER TABLE registration_payments DROP CONSTRAINT IF EXISTS registration_payments_points_check;
ALTER TABLE registration_payments ADD CONSTRAINT registration_payments_points_check
  CHECK (points_redeemed >= 0 AND points_discount >= 0 AND (payable_in_rupees IS NULL OR (payable_in_rupees > 0 AND payable_in_rupees + points_discount = amount_in_rupees)));

-- The rewards spec pays the direct referrer only (plus the main account's platform reward on every registration), so saved
-- rules lose their deeper levels; joinerPoints and rootPoints are now worked out from welcomePoints, referralBonusPoints
-- and masterPercent. Points already credited are not touched. The admin can still set deeper levels again in Referrals.
UPDATE app_settings
   SET value = (value - 'joinerPoints' - 'rootPoints')
               || jsonb_build_object('levelPoints', jsonb_build_array(COALESCE(value -> 'levelPoints' -> 0, '50'::jsonb)), 'deeperPoints', 0)
 WHERE key = 'referral_rules' AND jsonb_typeof(value) = 'object';
