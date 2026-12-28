-- Demo Clinic Seed (for Shadow Mode / local testing)
INSERT INTO clinics (id, name, slug, specialty_pack, waba_phone_id, followup_free_days, shadow_mode, config_json)
VALUES (
  '11111111-1111-1111-1111-111111111111',
  'Arogya Care Multi-Specialty & Dental Clinic',
  'arogya-care',
  'dental',
  'demo_waba_phone_123',
  7,
  TRUE,
  '{"address": "MG Road, Bengaluru", "parking": "Basement parking available"}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

-- Set tenant context for RLS-protected seed inserts
BEGIN;
SET LOCAL app.current_clinic_id = '11111111-1111-1111-1111-111111111111';

INSERT INTO doctors (id, clinic_id, name, specialty, consultation_fee, followup_fee, avg_consult_mins)
VALUES
  ('22222222-2222-2222-2222-222222222221', '11111111-1111-1111-1111-111111111111', 'Dr. Ananya Sharma', 'Dental & Endodontics', 500, 200, 30),
  ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', 'Dr. Rohan Mehta', 'General Physician', 400, 0, 15)
ON CONFLICT (id) DO NOTHING;

INSERT INTO treatments (clinic_id, name, category, price_min, price_max, duration_mins, prep_instructions)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'Root Canal Treatment (RCT)', 'Dental', 3500, 6500, 45, 'Have a light meal 1 hour before procedure.'),
  ('11111111-1111-1111-1111-111111111111', 'General OPD Consultation', 'General', 400, 400, 15, 'Bring previous prescriptions if any.');

INSERT INTO waba_templates (clinic_id, template_key, meta_template_name, category, language, status)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'appt_reminder_24h', 'clinic_appt_reminder_v1', 'utility', 'en', 'approved'),
  ('11111111-1111-1111-1111-111111111111', 'reactivation_6m', 'clinic_checkup_offer_v1', 'marketing', 'en', 'approved');

COMMIT;
