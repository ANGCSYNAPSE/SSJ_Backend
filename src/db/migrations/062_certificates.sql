-- Certificates (phase 6). A certificate has a TYPE (what it is for, and its words in each language) and a TEMPLATE (how it
-- looks: one of the website's drawn designs or an uploaded background, the logo, the seal, the QR code and any signatories).
-- Every certificate is numbered and can be checked by anyone at /certificates/<number>. Nothing here deletes a certificate:
-- one that is withdrawn is revoked, one that is replaced points at its replacement, and both keep their record.
-- Words may hold {title}, {date}, {designation}, {place}, {team} and {count}; the person's name is drawn on its own line.

-- ── how certificates look ──
CREATE TABLE IF NOT EXISTS certificate_templates (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name           VARCHAR(120) NOT NULL UNIQUE,
  design         VARCHAR(20)  NOT NULL DEFAULT 'shyam', -- shyam | royal | sapphire | emerald | golden | temple (drawn by the website)
  background_url TEXT,                                  -- an uploaded A4 landscape design, used instead of the drawn one
  logo_url       TEXT,                                  -- NULL: the Shyam Jagat logo
  show_logo      BOOLEAN      NOT NULL DEFAULT TRUE,
  show_seal      BOOLEAN      NOT NULL DEFAULT TRUE,
  show_qr        BOOLEAN      NOT NULL DEFAULT TRUE,
  -- [{ "name": {"en": "...", "hi": "..."}, "title": {"en": "...", "hi": "..."}, "signatureUrl": "..." }], at most three
  signatories    JSONB        NOT NULL DEFAULT '[]',
  is_default     BOOLEAN      NOT NULL DEFAULT FALSE,
  is_active      BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS certificate_templates_one_default ON certificate_templates (is_default) WHERE is_default;
DROP TRIGGER IF EXISTS certificate_templates_set_updated_at ON certificate_templates;
CREATE TRIGGER certificate_templates_set_updated_at BEFORE UPDATE ON certificate_templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO certificate_templates (name, design, is_default) VALUES
  ('Shyam Classic', 'shyam', TRUE),
  ('Royal Blue', 'sapphire', FALSE),
  ('Emerald', 'emerald', FALSE),
  ('Temple Toran', 'temple', FALSE)
ON CONFLICT (name) DO NOTHING;

-- ── what certificates are for ──
CREATE TABLE IF NOT EXISTS certificate_types (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key               VARCHAR(40)  NOT NULL UNIQUE,  -- the code's name for it (event_participation, national_team, ...)
  names             JSONB        NOT NULL DEFAULT '{}', -- {"en": "...", "hi": "..."}
  category          VARCHAR(20)  NOT NULL DEFAULT 'special' CHECK (category IN ('membership', 'volunteer', 'seva', 'referral', 'event', 'team', 'special')),
  -- who earns it: manual (the team chooses) | membership (a paid member) | volunteer (an approved volunteer)
  -- | referrals (at least rule_value people joined with their code) | event (the event's own rule) | team (an approved
  -- appointment to a designation that gives certificates) | seva (verified seva, phase 7)
  rule              VARCHAR(20)  NOT NULL DEFAULT 'manual' CHECK (rule IN ('manual', 'membership', 'volunteer', 'referrals', 'event', 'team', 'seva')),
  rule_value        INTEGER CHECK (rule_value IS NULL OR rule_value > 0),
  -- {"en": {"title": "...", "subtitle": "...", "presented": "...", "body": "..."}, "hi": {...}}; a language left out uses English
  texts             JSONB        NOT NULL DEFAULT '{}',
  template_id       UUID REFERENCES certificate_templates(id) ON DELETE SET NULL, -- NULL: the default template
  requires_approval BOOLEAN      NOT NULL DEFAULT FALSE, -- those made by a rule wait for the team's approval
  is_system         BOOLEAN      NOT NULL DEFAULT FALSE, -- the code issues it, so it cannot be deleted (it can be switched off)
  is_active         BOOLEAN      NOT NULL DEFAULT TRUE,
  sort_order        INTEGER      NOT NULL DEFAULT 0,
  description       VARCHAR(500),
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS certificate_types_set_updated_at ON certificate_types;
CREATE TRIGGER certificate_types_set_updated_at BEFORE UPDATE ON certificate_types FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO certificate_types (key, names, category, rule, rule_value, is_system, sort_order, template_id, texts) VALUES
  ('membership', '{"en": "General Membership Certificate", "hi": "सामान्य सदस्यता प्रमाण पत्र"}', 'membership', 'membership', NULL, TRUE, 10,
   (SELECT id FROM certificate_templates WHERE name = 'Shyam Classic'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF MEMBERSHIP", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "In recognition of becoming a member of the Shyam Jagat family. Your companionship on the sacred path of devotion and seva to Baba Shyam is a blessing to us. May his grace remain with you and your family always."},
     "hi": {"title": "सदस्यता प्रमाण पत्र", "subtitle": "श्याम जगत परिवार", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "श्याम जगत परिवार का सदस्य बनने पर आपका हार्दिक अभिनंदन। बाबा श्याम की भक्ति और सेवा के इस पावन पथ पर आपका साथ हमारे लिए सौभाग्य की बात है। बाबा श्याम की कृपा आप और आपके परिवार पर सदा बनी रहे।"}}'),
  ('volunteer', '{"en": "Volunteer Certificate", "hi": "स्वयंसेवक प्रमाण पत्र"}', 'volunteer', 'volunteer', NULL, TRUE, 20,
   (SELECT id FROM certificate_templates WHERE name = 'Emerald'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF SEVA AS A VOLUNTEER", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "In grateful recognition of offering time and seva as a volunteer of Shyam Jagat. Selfless service is the truest devotion to Baba Shyam."},
     "hi": {"title": "स्वयंसेवक प्रमाण पत्र", "subtitle": "निःस्वार्थ सेवा हेतु", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "श्याम जगत के स्वयंसेवक के रूप में अपना समय और सेवा समर्पित करने के लिए आपका हार्दिक आभार। निःस्वार्थ सेवा ही बाबा श्याम की सच्ची भक्ति है।"}}'),
  ('seva_participation', '{"en": "Seva Participation Certificate", "hi": "सेवा सहभागिता प्रमाण पत्र"}', 'seva', 'seva', NULL, TRUE, 30,
   (SELECT id FROM certificate_templates WHERE name = 'Emerald'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF SEVA PARTICIPATION", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "For offering seva at {title} on {date}. Every act of seva offered with love reaches Baba Shyam."},
     "hi": {"title": "सेवा सहभागिता प्रमाण पत्र", "subtitle": "श्याम जगत", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "{date} को {title} में सेवा देने के लिए आपका हार्दिक आभार। प्रेम से की गई हर सेवा बाबा श्याम तक पहुँचती है।"}}'),
  ('seva_appreciation', '{"en": "Seva Appreciation Certificate", "hi": "सेवा सम्मान पत्र"}', 'seva', 'manual', NULL, FALSE, 40,
   (SELECT id FROM certificate_templates WHERE name = 'Emerald'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF SEVA APPRECIATION", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "In appreciation of {title}. Your dedication to seva inspires the whole Shyam Jagat family."},
     "hi": {"title": "सेवा सम्मान पत्र", "subtitle": "श्याम जगत", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "{title} के लिए सादर सम्मान। सेवा के प्रति आपका समर्पण पूरे श्याम जगत परिवार के लिए प्रेरणा है।"}}'),
  ('referral_appreciation', '{"en": "Referral Appreciation Certificate", "hi": "प्रेरक सम्मान पत्र"}', 'referral', 'referrals', 10, TRUE, 50,
   (SELECT id FROM certificate_templates WHERE name = 'Shyam Classic'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF APPRECIATION", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "For bringing {count} devotees into the Shyam Jagat family. Thank you for spreading the love of Baba Shyam."},
     "hi": {"title": "प्रेरक सम्मान पत्र", "subtitle": "प्रशंसा एवं आभार", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "{count} श्याम भक्तों को श्याम जगत परिवार से जोड़ने के लिए आपका हार्दिक आभार। बाबा श्याम के प्रेम को सब तक पहुँचाने के लिए धन्यवाद।"}}'),
  ('event_enrollment', '{"en": "Event Enrolment Certificate", "hi": "आयोजन नामांकन प्रमाण पत्र"}', 'event', 'event', NULL, TRUE, 60,
   (SELECT id FROM certificate_templates WHERE name = 'Temple Toran'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF ENROLMENT", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "For enrolling in {title}, held on {date}. Jai Shri Shyam."},
     "hi": {"title": "नामांकन प्रमाण पत्र", "subtitle": "श्याम जगत", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "{date} को आयोजित {title} में नामांकन हेतु। जय श्री श्याम।"}}'),
  ('event_participation', '{"en": "Event Participation Certificate", "hi": "आयोजन सहभागिता प्रमाण पत्र"}', 'event', 'event', NULL, TRUE, 70,
   (SELECT id FROM certificate_templates WHERE name = 'Temple Toran'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF PARTICIPATION", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "For taking part in {title} on {date}. Your devotion and seva made it a blessed occasion."},
     "hi": {"title": "सहभागिता प्रमाण पत्र", "subtitle": "श्याम जगत", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "{date} को आयोजित {title} में सहभागिता हेतु। आपकी भक्ति और सेवा से यह अवसर धन्य हुआ।"}}'),
  ('event_achievement', '{"en": "Event Achievement Certificate", "hi": "आयोजन उपलब्धि प्रमाण पत्र"}', 'event', 'manual', NULL, FALSE, 80,
   (SELECT id FROM certificate_templates WHERE name = 'Temple Toran'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF ACHIEVEMENT", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "In recognition of {title}. Congratulations, and may Baba Shyam bless you always."},
     "hi": {"title": "उपलब्धि प्रमाण पत्र", "subtitle": "श्याम जगत", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "{title} हेतु सादर सम्मान। हार्दिक बधाई, बाबा श्याम का आशीर्वाद सदा बना रहे।"}}'),
  ('management_team', '{"en": "Management Team Certificate", "hi": "प्रबंधन टीम नियुक्ति पत्र"}', 'team', 'team', NULL, TRUE, 90,
   (SELECT id FROM certificate_templates WHERE name = 'Royal Blue'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF APPOINTMENT", "presented": "THIS IS TO CERTIFY THAT", "body": "is appointed {designation}, {place}, in the {team} of Shyam Jagat, from {date}. We trust in your leadership and seva for the devotees of Baba Shyam."},
     "hi": {"title": "नियुक्ति पत्र", "subtitle": "श्याम जगत", "presented": "प्रमाणित किया जाता है कि", "body": "को श्याम जगत की {team} में {place} के {designation} पद पर {date} से नियुक्त किया जाता है। बाबा श्याम के भक्तों की सेवा में आपके नेतृत्व पर हमें पूर्ण विश्वास है।"}}'),
  ('national_team', '{"en": "National Team Certificate", "hi": "राष्ट्रीय टीम नियुक्ति पत्र"}', 'team', 'team', NULL, TRUE, 100,
   (SELECT id FROM certificate_templates WHERE name = 'Royal Blue'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF APPOINTMENT", "presented": "THIS IS TO CERTIFY THAT", "body": "is appointed {designation}, {place}, in the {team} of Shyam Jagat, from {date}. We trust in your leadership and seva for the devotees of Baba Shyam."},
     "hi": {"title": "नियुक्ति पत्र", "subtitle": "श्याम जगत", "presented": "प्रमाणित किया जाता है कि", "body": "को श्याम जगत की {team} में {place} के {designation} पद पर {date} से नियुक्त किया जाता है। बाबा श्याम के भक्तों की सेवा में आपके नेतृत्व पर हमें पूर्ण विश्वास है।"}}'),
  ('international_team', '{"en": "International Team Certificate", "hi": "अंतरराष्ट्रीय टीम नियुक्ति पत्र"}', 'team', 'team', NULL, TRUE, 110,
   (SELECT id FROM certificate_templates WHERE name = 'Royal Blue'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF APPOINTMENT", "presented": "THIS IS TO CERTIFY THAT", "body": "is appointed {designation}, {place}, in the {team} of Shyam Jagat, from {date}. We trust in your leadership and seva for the devotees of Baba Shyam."},
     "hi": {"title": "नियुक्ति पत्र", "subtitle": "श्याम जगत", "presented": "प्रमाणित किया जाता है कि", "body": "को श्याम जगत की {team} में {place} के {designation} पद पर {date} से नियुक्त किया जाता है। बाबा श्याम के भक्तों की सेवा में आपके नेतृत्व पर हमें पूर्ण विश्वास है।"}}'),
  ('special_recognition', '{"en": "Special Recognition Certificate", "hi": "विशेष सम्मान पत्र"}', 'special', 'manual', NULL, FALSE, 120,
   (SELECT id FROM certificate_templates WHERE name = 'Shyam Classic'),
   '{"en": {"title": "CERTIFICATE", "subtitle": "OF RECOGNITION", "presented": "THIS CERTIFICATE IS PROUDLY PRESENTED TO", "body": "In special recognition of {title}. With gratitude from the Shyam Jagat family."},
     "hi": {"title": "विशेष सम्मान पत्र", "subtitle": "श्याम जगत", "presented": "सप्रेम एवं सादर प्रदान किया जाता है", "body": "{title} हेतु विशेष सम्मान। श्याम जगत परिवार की ओर से सादर आभार।"}}')
ON CONFLICT (key) DO NOTHING;

-- ── the languages certificates can be shown in (the admin adds more) ──
INSERT INTO app_settings (key, value)
VALUES ('certificate_languages', '[{"code": "en", "name": "English"}, {"code": "hi", "name": "हिन्दी"}]')
ON CONFLICT (key) DO NOTHING;

-- ── more on each certificate ──
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS type_id        UUID REFERENCES certificate_types(id) ON DELETE SET NULL;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS template_id    UUID REFERENCES certificate_templates(id) ON DELETE SET NULL;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS appointment_id UUID REFERENCES team_appointments(id) ON DELETE SET NULL;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS lang           VARCHAR(8) NOT NULL DEFAULT 'en'; -- the language it opens in
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS replaced_by    UUID REFERENCES certificates(id) ON DELETE SET NULL;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS approved_by    UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS approved_at    TIMESTAMPTZ;
-- issued | pending (waiting for approval) | rejected | revoked | replaced (reissued) | ended (the appointment it records ended)
ALTER TABLE certificates DROP CONSTRAINT IF EXISTS certificates_status_check;
ALTER TABLE certificates ADD CONSTRAINT certificates_status_check CHECK (status IN ('issued', 'pending', 'rejected', 'revoked', 'replaced', 'ended'));
UPDATE certificates c SET type_id = t.id FROM certificate_types t WHERE c.type_id IS NULL AND t.key = c.kind;
CREATE INDEX IF NOT EXISTS certificates_status_idx ON certificates (status, issued_at DESC);
-- one live certificate per appointment, and one of each once-only kind per person
CREATE UNIQUE INDEX IF NOT EXISTS certificates_one_per_appointment ON certificates (appointment_id) WHERE status IN ('issued', 'pending') AND appointment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS certificates_once_per_person ON certificates (user_id, kind) WHERE status IN ('issued', 'pending') AND kind IN ('membership', 'volunteer', 'referral_appreciation');

-- ── how a person's name is written in other languages, as they (or the team) saved it: {"hi": "रोहित शर्मा"} ──
-- Certificates never spell a name in another language by themselves; without a saved spelling they use the name as it is.
ALTER TABLE users ADD COLUMN IF NOT EXISTS name_translations JSONB NOT NULL DEFAULT '{}';
