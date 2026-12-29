-- When a seva is done. The devotee asks for a day and a time range; nothing is refused. The team then sets the final day and
-- time (it may move a request to balance the sevas of a day) and approves it, which tells the devotee.
ALTER TABLE donations ADD COLUMN IF NOT EXISTS preferred_time  VARCHAR(11);  -- "12:00-15:00", or "any"
ALTER TABLE donations ADD COLUMN IF NOT EXISTS schedule_status VARCHAR(12);  -- NULL (no day asked), 'requested', 'scheduled'
ALTER TABLE donations ADD COLUMN IF NOT EXISTS scheduled_date  DATE;         -- the day the team set
ALTER TABLE donations ADD COLUMN IF NOT EXISTS scheduled_time  VARCHAR(11);  -- "12:00-15:00"
ALTER TABLE donations ADD COLUMN IF NOT EXISTS scheduled_at    TIMESTAMPTZ;  -- when the team approved it
ALTER TABLE donations ADD COLUMN IF NOT EXISTS schedule_note   TEXT;         -- a word from the team to the devotee

-- Requests already made with a day are waiting for the team.
UPDATE donations SET schedule_status = 'requested' WHERE preferred_date IS NOT NULL AND schedule_status IS NULL;

CREATE INDEX IF NOT EXISTS donations_seva_day_idx ON donations (seva_type, COALESCE(scheduled_date, preferred_date)) WHERE seva_type IS NOT NULL;
