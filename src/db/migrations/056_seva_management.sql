-- Seva management: the team can see, correct and record sevas, and each person sees their own with a receipt.
ALTER TABLE donations ADD COLUMN IF NOT EXISTS user_id      UUID REFERENCES users(id) ON DELETE SET NULL; -- whose account it belongs to
ALTER TABLE donations ADD COLUMN IF NOT EXISTS source       VARCHAR(10) NOT NULL DEFAULT 'razorpay';      -- razorpay | manual (recorded by the team)
ALTER TABLE donations ADD COLUMN IF NOT EXISTS reference    VARCHAR(120);  -- cash receipt, UPI or cheque number of a recorded seva
ALTER TABLE donations ADD COLUMN IF NOT EXISTS paid_at      TIMESTAMPTZ;   -- the date on the receipt (editing a row must not move it)
ALTER TABLE donations ADD COLUMN IF NOT EXISTS recorded_by  UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS admin_note   VARCHAR(500);
-- What the website shows. Left empty, it shows what the devotee gave.
ALTER TABLE donations ADD COLUMN IF NOT EXISTS show_on_site BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE donations ADD COLUMN IF NOT EXISTS public_title VARCHAR(120);
ALTER TABLE donations ADD COLUMN IF NOT EXISTS public_name  VARCHAR(120);
ALTER TABLE donations ADD COLUMN IF NOT EXISTS public_wish  VARCHAR(200);

CREATE INDEX IF NOT EXISTS donations_user_idx ON donations (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS donations_email_idx ON donations (lower(email));

UPDATE donations SET paid_at = updated_at WHERE status = 'paid' AND paid_at IS NULL;

-- Whatever marks a donation paid (the browser, Razorpay's webhook), the date is noted here.
CREATE OR REPLACE FUNCTION donations_set_paid_at() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'paid' AND NEW.paid_at IS NULL THEN
    NEW.paid_at = NOW();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS donations_paid_at ON donations;
CREATE TRIGGER donations_paid_at
  BEFORE INSERT OR UPDATE ON donations
  FOR EACH ROW EXECUTE FUNCTION donations_set_paid_at();
