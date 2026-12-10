-- The team membership application asks about the person too: what they do, their organisation, earlier social work, about
-- themselves and why they want to join. Kept with the request, with the post they asked for:
--   { occupation, organisation, experience, about, why, requestedDesignation, otherDesignation }
-- requestedDesignation is what the member asked for; the request's own designation is what the team approves.
ALTER TABLE member_upgrades ADD COLUMN IF NOT EXISTS application JSONB;
