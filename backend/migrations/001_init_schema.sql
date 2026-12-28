-- Universal Clinic AI Agent — P0 Production Schema
-- Includes: btree_gist overlap guard, pgvector FAQ RAG, FORCE RLS, lock_expired & held_at

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TYPE appointment_status AS ENUM (
  'draft',
  'slot_locked',
  'lock_expired',
  'payment_pending',
  'confirmed',
  'checked_in',
  'in_consultation',
  'completed',
  'rescheduled',
  'cancelled_by_patient',
  'cancelled_by_clinic',
  'no_show',
  'escalated_emergency'
);

CREATE TYPE queue_priority AS ENUM ('normal', 'senior', 'emergency');
CREATE TYPE queue_status AS ENUM ('waiting', 'on_hold', 'in_consultation', 'completed', 'skipped');
CREATE TYPE waba_category AS ENUM ('utility', 'marketing');

CREATE TABLE clinics (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                TEXT NOT NULL,
  slug                TEXT UNIQUE NOT NULL,
  specialty_pack      TEXT NOT NULL DEFAULT 'general_opd',
  timezone            TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  waba_phone_id       TEXT UNIQUE,
  followup_free_days  INT NOT NULL DEFAULT 7,
  shadow_mode         BOOLEAN NOT NULL DEFAULT TRUE,
  config_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE doctors (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  specialty           TEXT NOT NULL,
  consultation_fee    INT NOT NULL DEFAULT 0,
  followup_fee        INT NOT NULL DEFAULT 0,
  avg_consult_mins    INT NOT NULL DEFAULT 15,
  schedule_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE treatments (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  category            TEXT,
  price_min           INT,
  price_max           INT,
  duration_mins       INT NOT NULL DEFAULT 15,
  prep_instructions   TEXT,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE clinic_faqs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  title               TEXT NOT NULL,
  content             TEXT NOT NULL,
  embedding           vector(768),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE family_accounts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  phone_e164          TEXT NOT NULL,
  preferred_language  TEXT NOT NULL DEFAULT 'hinglish',
  opted_out           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, phone_e164)
);

CREATE TABLE patients (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id             UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  family_account_id     UUID REFERENCES family_accounts(id) ON DELETE SET NULL,
  full_name             TEXT NOT NULL,
  age_years             INT,
  gender                TEXT,
  is_minor              BOOLEAN NOT NULL DEFAULT FALSE,
  guardian_patient_id   UUID REFERENCES patients(id),
  allergies             TEXT[] NOT NULL DEFAULT '{}',
  consent_given         BOOLEAN NOT NULL DEFAULT FALSE,
  consent_timestamp     TIMESTAMPTZ,
  retention_expires_at  TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_minor_guardian CHECK (
    is_minor = FALSE OR (guardian_patient_id IS NOT NULL AND consent_given = TRUE)
  )
);

CREATE TABLE patient_packages (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id          UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  treatment_id        UUID NOT NULL REFERENCES treatments(id),
  total_sessions      INT NOT NULL,
  used_sessions       INT NOT NULL DEFAULT 0,
  expires_at          TIMESTAMPTZ,
  status              TEXT NOT NULL DEFAULT 'active',
  CONSTRAINT chk_sessions CHECK (used_sessions <= total_sessions)
);

CREATE TABLE appointments (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  patient_id          UUID NOT NULL REFERENCES patients(id),
  doctor_id           UUID NOT NULL REFERENCES doctors(id),
  treatment_id        UUID REFERENCES treatments(id),
  package_id          UUID REFERENCES patient_packages(id),
  slot_start          TIMESTAMPTZ NOT NULL,
  slot_end            TIMESTAMPTZ NOT NULL,
  status              appointment_status NOT NULL DEFAULT 'draft',
  lock_expires_at     TIMESTAMPTZ,
  is_free_followup    BOOLEAN NOT NULL DEFAULT FALSE,
  fee_amount          INT NOT NULL DEFAULT 0,
  payment_status      TEXT NOT NULL DEFAULT 'unpaid',
  payment_ref         TEXT,
  intake_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key     TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, idempotency_key),
  CONSTRAINT chk_slot_order CHECK (slot_end > slot_start),
  -- Variable-duration overlap prevention (Dental / Derma / OPD)
  CONSTRAINT excl_active_doctor_slot EXCLUDE USING gist (
    clinic_id WITH =,
    doctor_id WITH =,
    tstzrange(slot_start, slot_end, '[)') WITH &&
  ) WHERE (status IN ('slot_locked', 'payment_pending', 'confirmed', 'checked_in', 'in_consultation'))
);

CREATE TABLE queue_tokens (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  doctor_id           UUID NOT NULL REFERENCES doctors(id),
  queue_date          DATE NOT NULL DEFAULT CURRENT_DATE,
  token_number        INT NOT NULL,
  appointment_id      UUID REFERENCES appointments(id),
  patient_id          UUID REFERENCES patients(id),
  walkin_name         TEXT,
  walkin_phone        TEXT,
  priority            queue_priority NOT NULL DEFAULT 'normal',
  status              queue_status NOT NULL DEFAULT 'waiting',
  held_at             TIMESTAMPTZ,
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, doctor_id, queue_date, token_number)
);

CREATE TABLE conversation_sessions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  family_account_id   UUID NOT NULL REFERENCES family_accounts(id),
  channel             TEXT NOT NULL DEFAULT 'whatsapp',
  ai_paused           BOOLEAN NOT NULL DEFAULT FALSE,
  ai_paused_until     TIMESTAMPTZ,
  rolling_summary     TEXT,
  last_message_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (clinic_id, family_account_id, channel)
);

CREATE TABLE waba_templates (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  template_key        TEXT NOT NULL,
  meta_template_name  TEXT NOT NULL,
  category            waba_category NOT NULL,
  language            TEXT NOT NULL DEFAULT 'en',
  status              TEXT NOT NULL DEFAULT 'pending',
  UNIQUE (clinic_id, template_key, language)
);

CREATE TABLE audit_logs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  actor_type          TEXT NOT NULL,
  actor_id            TEXT,
  event_type          TEXT NOT NULL,
  entity_type         TEXT,
  entity_id           UUID,
  payload_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Pre-tenant webhook dedupe & 3-sec debounce buffer (replaces Redis in v1)
CREATE TABLE webhook_events (
  msg_id              TEXT PRIMARY KEY,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE inbound_buffer (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  waba_phone_id       TEXT NOT NULL,
  sender_phone        TEXT NOT NULL,
  payload_json        JSONB NOT NULL,
  received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed           BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX idx_inbound_buffer_pending
ON inbound_buffer (waba_phone_id, sender_phone, received_at)
WHERE processed = FALSE;

-- Enforce RLS even on table owners (prevents silent bypass)
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'doctors', 'treatments', 'clinic_faqs', 'family_accounts', 'patients',
    'patient_packages', 'appointments', 'queue_tokens',
    'conversation_sessions', 'waba_templates', 'audit_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I
         USING (clinic_id = NULLIF(current_setting(''app.current_clinic_id'', true), '''')::uuid)
         WITH CHECK (clinic_id = NULLIF(current_setting(''app.current_clinic_id'', true), '''')::uuid);',
      t, t
    );
  END LOOP;
END $$;
