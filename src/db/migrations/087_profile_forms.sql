CREATE TABLE profile_forms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(80) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT FALSE,
  position INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  fields JSONB NOT NULL DEFAULT '[]',
  category TEXT UNIQUE
);
CREATE UNIQUE INDEX profile_forms_name ON profile_forms (lower(name));
ALTER TABLE custom_role_requests ADD COLUMN form_id UUID REFERENCES profile_forms(id),
  ADD COLUMN submission JSONB;
CREATE UNIQUE INDEX profile_form_registered ON custom_role_requests(user_id, form_id)
  WHERE status IN ('pending','approved');

INSERT INTO profile_forms(name,category,active,position) VALUES
 ('Artist','artist',true,1),('Musician','musician',true,2),('Temple','temple',true,3),
 ('Dharamshala','dharamshala',true,4),('Organisation (Mandal)','mandal',true,5),('Dancer','dancer',true,6);

INSERT INTO profile_forms(name,description,position,active,fields)
SELECT name,description,position,true,jsonb_build_array(
 '{"label":"Profile","type":"section"}'::jsonb,
 '{"label":"Display or business name","type":"text","required":true}'::jsonb,
 '{"label":"City and service area","type":"text","required":true}'::jsonb,
 jsonb_build_object('label',question,'type','textarea','required',true),
 '{"label":"Years of experience","type":"number"}'::jsonb,
 '{"label":"Available for","type":"checks","options":["Kirtan","Jagran","Festivals","Private events"]}'::jsonb,
 '{"label":"Travel","type":"choice","options":["Local only","Within my state","Across India"]}'::jsonb,
 '{"label":"Events and portfolio","type":"section"}'::jsonb,
 '{"label":"Previous events","type":"events"}'::jsonb,
 '{"label":"Upcoming events","type":"events"}'::jsonb,
 '{"label":"Portfolio or channel","type":"url"}'::jsonb,
 '{"label":"Photo gallery","type":"photos"}'::jsonb,
 '{"label":"Videos","type":"videos"}'::jsonb
) FROM (VALUES
 ('Kalakar','Share your devotional art and performance experience.',7,'Art forms, languages and repertoire'),
 ('Darbar','Showcase your darbar decoration services.',8,'Themes, setup sizes and installation time'),
 ('Sound','List audio equipment and sound services.',9,'Equipment, crowd capacity and power needs'),
 ('Singer','Share your voice and repertoire.',10,'Languages, singing styles and accompanists'),
 ('Light','List lighting design and installation services.',11,'Lighting equipment, power and rigging needs'),
 ('Parshad','Offer prashad preparation and distribution.',12,'Menu, ingredients and serving capacity'),
 ('Jhanki','Present your devotional tableaux.',13,'Themes, group size and stage requirements'),
 ('Printer','Offer event printing and design.',14,'Formats, quantities and delivery times'),
 ('Live Kirtan','Register your live kirtan group.',15,'Group members, programme duration and technical needs')
) AS templates(name,description,position,question);
