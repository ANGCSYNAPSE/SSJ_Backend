-- An event can also be announced to team members: by team (Management, National, International), designation and body
-- (with everything below it), e.g. {"teams": ["national"], "designationIds": [...], "bodyId": "..."}. Used when the
-- event's audience includes "team". NULL: no team audience.
ALTER TABLE events ADD COLUMN IF NOT EXISTS audience_team JSONB;
