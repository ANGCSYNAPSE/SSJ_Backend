-- Payments and designation changes. A designation change is a request with its own price (the new fee, less what was already
-- paid); the designation changes only once it is paid and approved. Every verified payment is allocated to what it pays for
-- (membership, each designation), refunds and discounts are recorded, and the original payment is never altered.

-- ── team payments: online ones too, refunds, and what they were for ──
ALTER TABLE payment_records ADD COLUMN IF NOT EXISTS gateway_order_id   VARCHAR(255);
ALTER TABLE payment_records ADD COLUMN IF NOT EXISTS gateway_payment_id VARCHAR(255);
ALTER TABLE payment_records ADD COLUMN IF NOT EXISTS change_request_id  UUID;
ALTER TABLE payment_records ADD COLUMN IF NOT EXISTS refunded_amount    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payment_records ADD COLUMN IF NOT EXISTS refund_reason      VARCHAR(500);
ALTER TABLE payment_records ADD COLUMN IF NOT EXISTS refunded_at        TIMESTAMPTZ;
ALTER TABLE payment_records ADD COLUMN IF NOT EXISTS refunded_by        UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_records_gateway_order ON payment_records (gateway_order_id) WHERE gateway_order_id IS NOT NULL;
-- an online payment starts 'pending' and becomes 'verified' or 'failed'
ALTER TABLE payment_records DROP CONSTRAINT IF EXISTS payment_records_status_check;
ALTER TABLE payment_records ADD CONSTRAINT payment_records_status_check CHECK (status IN ('verified', 'pending', 'failed', 'rejected', 'refunded'));
ALTER TABLE payment_records DROP CONSTRAINT IF EXISTS payment_records_refund_check;
ALTER TABLE payment_records ADD CONSTRAINT payment_records_refund_check CHECK (refunded_amount >= 0 AND refunded_amount <= amount);

-- ── a discount the team gives on one application or appointment ──
ALTER TABLE team_appointments ADD COLUMN IF NOT EXISTS discount        INTEGER NOT NULL DEFAULT 0 CHECK (discount >= 0);
ALTER TABLE team_appointments ADD COLUMN IF NOT EXISTS discount_reason VARCHAR(500);

-- ── designation changes (upgrades, downgrades, moves) ──
CREATE TABLE IF NOT EXISTS designation_change_requests (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  appointment_id    UUID        NOT NULL REFERENCES team_appointments(id) ON DELETE CASCADE,
  to_designation_id UUID        NOT NULL REFERENCES designations(id) ON DELETE RESTRICT,
  to_body_id        UUID        NOT NULL REFERENCES org_bodies(id) ON DELETE RESTRICT,
  to_plan_id        UUID REFERENCES membership_plans(id) ON DELETE SET NULL,
  initiated_by      VARCHAR(5)  NOT NULL CHECK (initiated_by IN ('user', 'admin')),
  reason            VARCHAR(1000),
  -- offered (by the team, waiting for the person) → awaiting_payment → awaiting_approval → completed;
  -- or declined (by the person) / cancelled (by the team)
  status            VARCHAR(20) NOT NULL CHECK (status IN ('offered', 'awaiting_payment', 'awaiting_approval', 'completed', 'declined', 'cancelled')),
  old_fee           INTEGER     NOT NULL DEFAULT 0,  -- the designation being left
  new_fee           INTEGER     NOT NULL DEFAULT 0,
  plan_fee          INTEGER     NOT NULL DEFAULT 0,
  paid_before       INTEGER     NOT NULL DEFAULT 0,  -- verified payments counted when it was made
  due               INTEGER     NOT NULL DEFAULT 0,  -- what was left to pay when it was made (worked out again whenever it is shown)
  waived            INTEGER     NOT NULL DEFAULT 0,  -- what the team waived, with the reason
  waive_reason      VARCHAR(500),
  requires_approval BOOLEAN     NOT NULL DEFAULT TRUE,
  decided_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at        TIMESTAMPTZ,
  history           JSONB       NOT NULL DEFAULT '[]',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS designation_change_requests_user_idx ON designation_change_requests (user_id, created_at DESC);
-- one open change per appointment
CREATE UNIQUE INDEX IF NOT EXISTS designation_change_requests_one_open ON designation_change_requests (appointment_id)
  WHERE status IN ('offered', 'awaiting_payment', 'awaiting_approval');
DROP TRIGGER IF EXISTS designation_change_requests_set_updated_at ON designation_change_requests;
CREATE TRIGGER designation_change_requests_set_updated_at BEFORE UPDATE ON designation_change_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── which payment pays for what: worked out again for a person whenever their payments or charges change ──
CREATE TABLE IF NOT EXISTS payment_allocations (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payment_source VARCHAR(8)  NOT NULL CHECK (payment_source IN ('joining', 'team')),  -- registration_payments / payment_records
  payment_id     UUID        NOT NULL,
  charge         VARCHAR(12) NOT NULL CHECK (charge IN ('membership', 'designation', 'credit')),  -- credit = not needed yet
  appointment_id UUID REFERENCES team_appointments(id) ON DELETE SET NULL,
  label          VARCHAR(200) NOT NULL,
  amount         INTEGER     NOT NULL CHECK (amount > 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS payment_allocations_user_idx ON payment_allocations (user_id);
