import asyncio
from contextlib import asynccontextmanager
from uuid import UUID

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from app.agent.orchestrator import handle_turn
from app.channels.voice_live import router as voice_live_router
from app.channels.whatsapp import router as whatsapp_router
from app.core.db import close_db_pool, get_system_conn, get_tenant_conn, init_db_pool
from app.workers.debounce_worker import run_debounce_loop
from app.workers.scheduler import run_scheduler_loop


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db_pool()
    debounce_task = asyncio.create_task(run_debounce_loop())
    scheduler_task = asyncio.create_task(run_scheduler_loop())
    yield
    debounce_task.cancel()
    scheduler_task.cancel()
    await close_db_pool()


app = FastAPI(title="Universal Clinic AI Agent (v1 - Supabase)", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(whatsapp_router)
app.include_router(voice_live_router)


@app.get("/health")
async def health():
    return {"status": "ok"}


class CreateClinicRequest(BaseModel):
    name: str
    specialty_pack: str = "general_opd"
    doctor_name: str = "Dr. Sharma"
    doctor_specialty: str = "General Physician"
    consultation_fee: int = 500


@app.get("/api/clinics")
async def list_clinics():
    async with get_system_conn() as conn:
        rows = await conn.fetch("SELECT id, name, specialty_pack, shadow_mode FROM clinics ORDER BY created_at ASC")
        return {"clinics": [dict(r) for r in rows]}


@app.post("/api/clinics")
async def create_clinic(req: CreateClinicRequest):
    """1-click universal clinic onboarding (creates clinic + default doctor)."""
    import re
    slug = re.sub(r"[^a-z0-9]+", "-", req.name.lower()).strip("-")[:40]
    async with get_system_conn() as conn:
        clinic_id = await conn.fetchval(
            """
            INSERT INTO clinics (name, slug, specialty_pack, shadow_mode)
            VALUES ($1, $2 || '-' || substr(gen_random_uuid()::text, 1, 6), $3, TRUE)
            RETURNING id
            """,
            req.name, slug or "clinic", req.specialty_pack,
        )
    async with get_tenant_conn(clinic_id) as conn:
        await conn.execute(
            """
            INSERT INTO doctors (clinic_id, name, specialty, consultation_fee, followup_fee, avg_consult_mins)
            VALUES ($1, $2, $3, $4, 0, 15)
            """,
            clinic_id, req.doctor_name, req.doctor_specialty, req.consultation_fee,
        )
    return {"id": str(clinic_id), "name": req.name, "specialty_pack": req.specialty_pack}


class TestChatRequest(BaseModel):
    clinic_id: UUID = UUID("11111111-1111-1111-1111-111111111111")
    phone_e164: str = "+919999999999"
    message: str
    role: str = "patient"


@app.post("/api/test-chat")
async def test_chat(req: TestChatRequest):
    """Test the full AI Agent + Supabase tools directly from Swagger without Meta WABA."""
    return await handle_turn(req.clinic_id, req.phone_e164, req.message, role=req.role)


class WalkInRequest(BaseModel):
    doctor_id: UUID
    walkin_name: str
    walkin_phone: str | None = None
    priority: str = "normal"  # normal | senior | emergency


class QueueStatusUpdate(BaseModel):
    status: str  # waiting | on_hold | in_consultation | completed | skipped


@app.get("/api/clinics/{clinic_id}/doctors")
async def list_doctors(clinic_id: UUID):
    async with get_tenant_conn(clinic_id) as conn:
        rows = await conn.fetch(
            "SELECT id, name, specialty, avg_consult_mins FROM doctors WHERE is_active = TRUE ORDER BY name"
        )
        return {"doctors": [dict(r) for r in rows]}


@app.get("/api/clinics/{clinic_id}/queue")
async def get_queue_for_polling(clinic_id: UUID, doctor_id: UUID):
    """5-second polling endpoint for Receptionist Queue UI."""
    async with get_tenant_conn(clinic_id) as conn:
        rows = await conn.fetch(
            """
            SELECT id, token_number, walkin_name, priority, status, held_at, started_at
            FROM queue_tokens
            WHERE doctor_id = $1 AND queue_date = CURRENT_DATE
            ORDER BY
              CASE priority WHEN 'emergency' THEN 1 WHEN 'senior' THEN 2 ELSE 3 END,
              token_number ASC
            """,
            doctor_id,
        )
        return {"tokens": [dict(r) for r in rows]}


@app.post("/api/clinics/{clinic_id}/queue/walkin")
async def add_walkin_token(clinic_id: UUID, req: WalkInRequest):
    """1-click Walk-In token generator for receptionist rush-hour UI."""
    async with get_tenant_conn(clinic_id) as conn:
        next_num = await conn.fetchval(
            """
            SELECT COALESCE(MAX(token_number), 0) + 1
            FROM queue_tokens
            WHERE doctor_id = $1 AND queue_date = CURRENT_DATE
            """,
            req.doctor_id,
        )
        row = await conn.fetchrow(
            """
            INSERT INTO queue_tokens (clinic_id, doctor_id, token_number, walkin_name, walkin_phone, priority)
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id, token_number, priority, status
            """,
            clinic_id, req.doctor_id, next_num, req.walkin_name, req.walkin_phone, req.priority,
        )
        return dict(row)


@app.patch("/api/clinics/{clinic_id}/queue/{token_id}/status")
async def update_queue_token_status(clinic_id: UUID, token_id: UUID, req: QueueStatusUpdate):
    """1-click Started / Hold / Done / Skipped toggle for receptionist UI."""
    if req.status not in ("waiting", "on_hold", "in_consultation", "completed", "skipped"):
        raise HTTPException(status_code=400, detail="Invalid queue status")

    async with get_tenant_conn(clinic_id) as conn:
        row = await conn.fetchrow(
            """
            UPDATE queue_tokens
            SET status = $2::queue_status,
                held_at = CASE WHEN $2 = 'on_hold' THEN now() ELSE held_at END,
                started_at = CASE WHEN $2 = 'in_consultation' AND started_at IS NULL THEN now() ELSE started_at END,
                completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END
            WHERE id = $1
            RETURNING id, token_number, status, held_at, started_at, completed_at
            """,
            token_id, req.status,
        )
        if not row:
            raise HTTPException(status_code=404, detail="Token not found")
        return dict(row)


@app.get("/api/clinics/{clinic_id}/inbox")
async def list_paused_inbox(clinic_id: UUID):
    """Lists conversations where AI is paused (human handoff / red-flag)."""
    async with get_tenant_conn(clinic_id) as conn:
        rows = await conn.fetch(
            """
            SELECT cs.id, fa.phone_e164, cs.ai_paused, cs.ai_paused_until, cs.last_message_at
            FROM conversation_sessions cs
            JOIN family_accounts fa ON fa.id = cs.family_account_id
            WHERE cs.ai_paused = TRUE
            ORDER BY cs.last_message_at DESC
            """
        )
        return {"conversations": [dict(r) for r in rows]}


@app.post("/api/clinics/{clinic_id}/inbox/{session_id}/resume")
async def resume_ai_session(clinic_id: UUID, session_id: UUID):
    async with get_tenant_conn(clinic_id) as conn:
        await conn.execute(
            "UPDATE conversation_sessions SET ai_paused = FALSE, ai_paused_until = NULL WHERE id = $1",
            session_id,
        )
        return {"resumed": True}


class ShadowToggle(BaseModel):
    shadow_mode: bool


@app.patch("/api/clinics/{clinic_id}/shadow-mode")
async def toggle_shadow_mode(clinic_id: UUID, req: ShadowToggle):
    async with get_system_conn() as conn:
        await conn.execute("UPDATE clinics SET shadow_mode = $2 WHERE id = $1", clinic_id, req.shadow_mode)
        return {"shadow_mode": req.shadow_mode}


@app.get("/api/clinics/{clinic_id}/automations")
async def list_recent_automations(clinic_id: UUID):
    """Live feed of autonomous AI actions (red flags, no-show recovery, handoffs) + today's queue."""
    async with get_tenant_conn(clinic_id) as conn:
        events = await conn.fetch(
            """
            SELECT id, actor_type, event_type, payload_json, created_at
            FROM audit_logs
            ORDER BY created_at DESC
            LIMIT 20
            """
        )
        tokens = await conn.fetch(
            """
            SELECT qt.id, qt.token_number, qt.walkin_name, qt.priority, qt.status, d.name AS doctor_name
            FROM queue_tokens qt
            JOIN doctors d ON d.id = qt.doctor_id
            WHERE qt.queue_date = CURRENT_DATE
            ORDER BY qt.token_number DESC
            LIMIT 10
            """
        )
        return {"events": [dict(r) for r in events], "queue": [dict(r) for r in tokens]}


@app.get("/api/clinics/{clinic_id}/records")
async def get_clinic_records(clinic_id: UUID):
    """Returns persistent appointments, patients, doctors, and patient chat threads."""
    async with get_tenant_conn(clinic_id) as conn:
        appointments = await conn.fetch(
            """
            SELECT a.id, a.slot_start, a.status, a.fee_amount, a.is_free_followup,
                   p.full_name AS patient_name, d.name AS doctor_name
            FROM appointments a
            JOIN patients p ON p.id = a.patient_id
            JOIN doctors d ON d.id = a.doctor_id
            ORDER BY a.created_at DESC
            LIMIT 30
            """
        )
        patients = await conn.fetch(
            """
            SELECT p.id, p.full_name, p.age_years, p.gender, p.is_minor, fa.phone_e164
            FROM patients p
            LEFT JOIN family_accounts fa ON fa.id = p.family_account_id
            ORDER BY p.created_at DESC
            LIMIT 30
            """
        )
        doctors = await conn.fetch(
            "SELECT id, name, specialty, consultation_fee, followup_fee FROM doctors WHERE is_active = TRUE ORDER BY name"
        )
        chats = await conn.fetch(
            """
            SELECT fa.id AS family_account_id, fa.phone_e164,
                   COALESCE(cs.ai_paused, FALSE) AS ai_paused,
                   (SELECT content FROM chat_messages cm WHERE cm.family_account_id = fa.id ORDER BY cm.created_at DESC LIMIT 1) AS last_message,
                   (SELECT created_at FROM chat_messages cm WHERE cm.family_account_id = fa.id ORDER BY cm.created_at DESC LIMIT 1) AS last_at
            FROM family_accounts fa
            LEFT JOIN conversation_sessions cs ON cs.family_account_id = fa.id AND cs.channel = 'whatsapp'
            ORDER BY last_at DESC NULLS LAST, fa.created_at DESC
            LIMIT 30
            """
        )
        return {
            "appointments": [dict(r) for r in appointments],
            "patients": [dict(r) for r in patients],
            "doctors": [dict(r) for r in doctors],
            "chats": [dict(r) for r in chats],
        }


@app.get("/api/clinics/{clinic_id}/chats/{family_account_id}/messages")
async def get_patient_chat_history(clinic_id: UUID, family_account_id: UUID):
    """Returns full persistent chat history for a specific patient/family phone number."""
    async with get_tenant_conn(clinic_id) as conn:
        rows = await conn.fetch(
            """
            SELECT id, role, content, red_flag, tool_trace_json, created_at
            FROM chat_messages
            WHERE family_account_id = $1
            ORDER BY created_at ASC
            LIMIT 100
            """,
            family_account_id,
        )
        return {"messages": [dict(r) for r in rows]}
