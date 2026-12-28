-- Persistent patient-by-patient chat history (with RLS)
CREATE TABLE IF NOT EXISTS chat_messages (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  clinic_id           UUID NOT NULL REFERENCES clinics(id) ON DELETE CASCADE,
  family_account_id   UUID NOT NULL REFERENCES family_accounts(id) ON DELETE CASCADE,
  role                TEXT NOT NULL CHECK (role IN ('user', 'agent')),
  content             TEXT NOT NULL,
  red_flag            TEXT,
  tool_trace_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_family
ON chat_messages (clinic_id, family_account_id, created_at ASC);

ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_messages FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'chat_messages' AND policyname = 'tenant_isolation_chat_messages'
  ) THEN
    CREATE POLICY tenant_isolation_chat_messages ON chat_messages
      USING (clinic_id = NULLIF(current_setting('app.current_clinic_id', true), '')::uuid)
      WITH CHECK (clinic_id = NULLIF(current_setting('app.current_clinic_id', true), '')::uuid);
  END IF;
END $$;
