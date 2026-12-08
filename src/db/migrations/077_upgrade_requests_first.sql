-- Member upgrades now start with a request, not a payment. The member chooses the place they will serve (state, district,
-- city or town, village, sector, colony or society) and a designation (President, Vice President, General Secretary,
-- Secretary, Trustee or Member) and sends it. The team looks at it, approves it and sets the fee, and only then does the
-- member pay. Once that fee is paid (online, or recorded by the team) the upgrade is done.
--
--   requested → (team approves, sets the fee) → pending_payment → (paid) → approved
--             → (team approves with no fee) → approved
--   requested / pending_payment → rejected (by the team) or cancelled (by the member)
--
-- Requests made the old way (paid first) keep going through pending_approval as before.

ALTER TABLE member_upgrades ADD COLUMN IF NOT EXISTS designation VARCHAR(40);
-- when the team approved the request and set its fee (NULL = an old request that was paid before the team saw it)
ALTER TABLE member_upgrades ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE member_upgrades ADD COLUMN IF NOT EXISTS accepted_by UUID REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE member_upgrades DROP CONSTRAINT IF EXISTS member_upgrades_status_check;
ALTER TABLE member_upgrades ADD CONSTRAINT member_upgrades_status_check
  CHECK (status IN ('requested', 'pending_payment', 'pending_approval', 'approved', 'rejected', 'cancelled'));
ALTER TABLE member_upgrades ALTER COLUMN status SET DEFAULT 'requested';

-- still one open request per person at a time, a new one waiting for the team included
DROP INDEX IF EXISTS member_upgrades_one_open;
CREATE UNIQUE INDEX IF NOT EXISTS member_upgrades_one_open ON member_upgrades (user_id) WHERE status IN ('requested', 'pending_payment', 'pending_approval');
