-- Districts notified after 069 was written, as listed in the Government's Local Government Directory (LGD): Delhi's
-- 2025 reorganisation into 13 districts, Hansi (Haryana), Markapuram and Polavaram (Andhra Pradesh) and Sankoo (Ladakh).
-- Shahdara is no longer a Delhi district in LGD; it is switched off (not deleted) unless people already serve in it.
INSERT INTO org_bodies (team, parent_id, name, type, sort_order)
SELECT 'national', s.id, d.district, 'District', 100
  FROM (VALUES
    ('Delhi', 'Central North Delhi'), ('Delhi', 'Old Delhi'), ('Delhi', 'Outer North Delhi'),
    ('Haryana', 'Hansi'), ('Andhra Pradesh', 'Markapuram'), ('Andhra Pradesh', 'Polavaram'), ('Ladakh', 'Sankoo')
  ) AS d(state, district)
  JOIN org_bodies root ON root.team = 'national' AND root.parent_id IS NULL
  JOIN org_bodies s ON s.parent_id = root.id AND lower(s.name) = lower(d.state)
ON CONFLICT DO NOTHING;

UPDATE org_bodies b SET is_active = FALSE
  FROM org_bodies s
 WHERE b.parent_id = s.id AND s.team = 'national' AND lower(s.name) = 'delhi' AND lower(b.name) = 'shahdara'
   AND NOT EXISTS (SELECT 1 FROM team_appointments a WHERE a.body_id = b.id AND a.status IN ('pending_payment', 'pending_approval', 'approved'))
   AND NOT EXISTS (SELECT 1 FROM org_bodies c WHERE c.parent_id = b.id);
