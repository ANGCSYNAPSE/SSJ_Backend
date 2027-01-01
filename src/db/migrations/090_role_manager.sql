-- Role Manager: each role in "Upgrade profile" (a profile form) gets what the website needs to show it as its own kind of
-- profile, all set by the team in the admin:
--
--   name_hi     its Hindi name
--   icon        one of the website's role icons (mic, music, drum, landmark ...)
--   theme       the colour theme of the person's form, public page and profile once approved (stage, midnight, rose ...)
--   role_group  where it is listed: artists, services (sound, light, printing ...), places (temples, dharamshalas) or
--               organisations (mandals)
--   subtypes    the kinds a person can choose from, e.g. Singer: Bhajan singer, Kirtan singer ...
--   showcase    what an approved profile shows publicly, and how much: gallery, videos, events, social links ...
--
-- artist_group stays, kept equal to (role_group = 'artists' or 'services'), for the parts of the website that read it.

ALTER TABLE profile_forms
  ADD COLUMN IF NOT EXISTS name_hi    VARCHAR(80),
  ADD COLUMN IF NOT EXISTS icon       VARCHAR(40) NOT NULL DEFAULT 'sparkles',
  ADD COLUMN IF NOT EXISTS theme      VARCHAR(20) NOT NULL DEFAULT 'saffron',
  ADD COLUMN IF NOT EXISTS role_group VARCHAR(20) NOT NULL DEFAULT 'artists',
  ADD COLUMN IF NOT EXISTS subtypes   JSONB       NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS showcase   JSONB       NOT NULL DEFAULT
    '{"listed":true,"gallery":true,"videos":true,"events":true,"socials":true,"playlist":true,"achievements":true,"bookings":false,"photos":2,"clips":2}',
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$ BEGIN
  ALTER TABLE profile_forms ADD CONSTRAINT profile_forms_role_group_check CHECK (role_group IN ('artists', 'services', 'places', 'organisations'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- where each role is listed, from what it is
UPDATE profile_forms SET role_group = 'places'        WHERE category IN ('temple', 'dharamshala');
UPDATE profile_forms SET role_group = 'organisations' WHERE category = 'mandal';
UPDATE profile_forms SET role_group = 'services'      WHERE category IS NULL AND name IN ('Darbar', 'Sound', 'Light', 'Parshad', 'Printer');
UPDATE profile_forms SET role_group = 'places'        WHERE role_group = 'artists' AND NOT artist_group AND category IS NULL;

-- a look, a Hindi name and the kinds for each role already made
UPDATE profile_forms f SET name_hi = v.hi, icon = v.icon, theme = v.theme, subtypes = v.kinds::jsonb
  FROM (VALUES
    ('Artist',                'कलाकार',       'palette',   'lotus',    '["Painter","Rangoli artist","Sculptor","Mehndi artist","Calligrapher","Photographer"]'),
    ('Musician',              'संगीतकार',     'music',     'midnight', '["Tabla","Harmonium","Dholak","Flute","Sitar","Violin","Keyboard","Guitar","Percussion"]'),
    ('Dancer',                'नर्तक',        'footprints','rose',     '["Kathak","Bharatanatyam","Odissi","Garba / Dandiya","Folk dance","Devotional dance"]'),
    ('Singer',                'गायक',         'mic',       'stage',    '["Bhajan singer","Kirtan singer","Jagran singer","Sufi singer","Classical vocalist","Folk singer","Playback singer"]'),
    ('Live Kirtan',           'लाइव कीर्तन',  'drum',      'stage',    '["Kirtan mandali","Jagran party","Bhajan sandhya group","Chowki"]'),
    ('Kalakar',               'कलाकार',       'drama',     'lotus',    '["Actor","Jhanki artist","Kathavachak","Poet","Storyteller"]'),
    ('Jhanki',                'झांकी',        'sparkles',  'rose',     '["Live jhanki","Tableau","Mobile jhanki"]'),
    ('Darbar',                'दरबार',        'flower',    'royal',    '["Phool bangla","Darbar decoration","Stage design"]'),
    ('Sound',                 'साउंड',        'speaker',   'midnight', '["Sound system","DJ","Live mixing"]'),
    ('Light',                 'लाइट',         'lightbulb', 'midnight', '["Stage lighting","Decorative lighting","LED screens"]'),
    ('Parshad',               'प्रसाद',       'utensils',  'earth',    '["Halwai","Bhandara catering","Prasad packing"]'),
    ('Printer',               'प्रिंटर',      'printer',   'earth',    '["Flex and banners","Invitations","Books and pamphlets"]'),
    ('Temple',                'मंदिर',        'landmark',  'royal',    '["Mandir","Dham","Ashram","Shrine"]'),
    ('Dharamshala',           'धर्मशाला',     'bed',       'sky',      '["Dharamshala","Guest house","Bhawan"]'),
    ('Organisation (Mandal)', 'मंडल',         'users',     'emerald',  '["Bhajan mandal","Nishan yatra committee","Seva samiti","Trust"]')
  ) AS v(name, hi, icon, theme, kinds)
 WHERE f.name = v.name AND f.subtypes = '[]'::jsonb;

-- places and organisations show bookings and opening hours, not a playlist
UPDATE profile_forms SET showcase = showcase || '{"playlist":false,"achievements":false}'::jsonb WHERE role_group IN ('places', 'organisations');

UPDATE profile_forms SET artist_group = role_group IN ('artists', 'services');
