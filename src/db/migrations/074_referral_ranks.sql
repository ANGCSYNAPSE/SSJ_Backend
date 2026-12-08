-- Ranks: the referral milestones become medals. Seven metals (Bronze to Arc), three steps in each (3, then 2, then 1): a
-- person starts at Bronze 3 and climbs as more people join under them. The admin can rename them and change every target.

ALTER TABLE referral_milestones ADD COLUMN IF NOT EXISTS tier VARCHAR(20);
ALTER TABLE referral_milestones ADD COLUMN IF NOT EXISTS division SMALLINT CHECK (division IS NULL OR division BETWEEN 1 AND 3);

-- when the person saw the "you reached a new rank" dialog (null = not yet)
ALTER TABLE referral_achievements ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS referral_achievements_unseen ON referral_achievements (user_id) WHERE seen_at IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM referral_milestones WHERE tier IS NOT NULL) THEN
    -- what was reached before is history: no dialog for it
    UPDATE referral_achievements SET seen_at = achieved_at WHERE seen_at IS NULL;
    -- the old milestones make way: removed if nobody reached them, otherwise switched off and kept after the ranks
    DELETE FROM referral_milestones m WHERE NOT EXISTS (SELECT 1 FROM referral_achievements a WHERE a.milestone_id = m.id);
    UPDATE referral_milestones SET level = level + 10000, is_active = FALSE;

    -- Bronze 3 at 1 person, Bronze 2 from 2, Bronze 1 from 6, Silver 3 from 11, Silver 2 from 26; then each step doubles
    INSERT INTO referral_milestones (level, name, tier, division, target)
    SELECT r.level, r.name, r.tier, r.division, r.target
      FROM (VALUES
        (1, 'Bronze 3', 'bronze', 3, 1),
        (2, 'Bronze 2', 'bronze', 2, 2),
        (3, 'Bronze 1', 'bronze', 1, 6),
        (4, 'Silver 3', 'silver', 3, 11),
        (5, 'Silver 2', 'silver', 2, 26),
        (6, 'Silver 1', 'silver', 1, 51),
        (7, 'Gold 3', 'gold', 3, 101),
        (8, 'Gold 2', 'gold', 2, 201),
        (9, 'Gold 1', 'gold', 1, 401),
        (10, 'Platinum 3', 'platinum', 3, 801),
        (11, 'Platinum 2', 'platinum', 2, 1601),
        (12, 'Platinum 1', 'platinum', 1, 3201),
        (13, 'Diamond 3', 'diamond', 3, 6401),
        (14, 'Diamond 2', 'diamond', 2, 12801),
        (15, 'Diamond 1', 'diamond', 1, 25601),
        (16, 'Crown 3', 'crown', 3, 51201),
        (17, 'Crown 2', 'crown', 2, 102401),
        (18, 'Crown 1', 'crown', 1, 204801),
        (19, 'Arc 3', 'arc', 3, 409601),
        (20, 'Arc 2', 'arc', 2, 819201),
        (21, 'Arc 1', 'arc', 1, 1638401)
      ) AS r(level, name, tier, division, target);
  END IF;
END $$;
