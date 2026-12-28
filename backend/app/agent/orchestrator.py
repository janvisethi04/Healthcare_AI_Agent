import json
import uuid
from datetime import datetime
from typing import Any
from uuid import UUID

from google import genai
from google.genai import types

from app.agent import tools as agent_tools
from app.agent.rag import search_clinic_faqs
from app.agent.red_flag_gate import check_red_flags
from app.agent.tools import SessionContext
from app.core.config import settings
from app.core.db import get_system_conn, get_tenant_conn

SYSTEM_PROMPT = """You are the AI Clinic Receptionist & Care Coordinator for {clinic_name} (Specialty: {specialty_pack}).
Today's date/time in clinic timezone ({timezone}) is {now_local}.

STRICT RULES:
1. Triage != Diagnosis: NEVER diagnose a condition or prescribe any medicine. Always recommend consulting a doctor.
2. Always use the provided tools for doctors, treatments, slots, fees, and bookings. NEVER invent slot times or fees.
3. Family accounts: Before booking, check `list_family_patients`. If new or for a family member, call `create_patient_profile` (collect Name, Age, Gender; for minors require guardian + consent).
4. Booking flow: `check_slots` -> `check_followup_and_package` -> `lock_slot` (3-min hold) -> `confirm_booking`.
5. Language: Reply naturally in the patient's language (English, Hindi, or Hinglish), concise and polite.
6. If the user is frustrated, asks complex clinical questions, or requests a human, call `handoff_to_human`.
"""


STAFF_PROMPT_ADDON = """
STAFF VOICE MODE ENABLED:
You are speaking with authorized clinic staff/owner. You can now ALSO execute:
- `staff_onboard_clinic_or_doctor` (add new clinics, doctors, or treatments by voice)
- `staff_manage_queue` (add walk-in tokens or mark tokens start/hold/done/skip by voice)
- `staff_manage_handoffs` (list paused chats or resume AI for a patient phone)
Execute staff commands immediately and confirm concisely.
"""


def _build_tool_declarations(role: str = "patient") -> list[types.FunctionDeclaration]:
    decls = [
        types.FunctionDeclaration(
            name="get_doctors_and_treatments",
            description="Fetch active doctors, specialties, fees, and treatment catalog.",
            parameters_json_schema={
                "type": "object",
                "properties": {
                    "specialty": {"type": "string"},
                    "search_query": {"type": "string"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="check_slots",
            description="Get live available slots for a doctor on YYYY-MM-DD.",
            parameters_json_schema={
                "type": "object",
                "required": ["doctor_id", "date_str"],
                "properties": {
                    "doctor_id": {"type": "string"},
                    "date_str": {"type": "string"},
                    "duration_mins": {"type": "integer"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="list_family_patients",
            description="List existing patient profiles linked to this phone number.",
            parameters_json_schema={"type": "object", "properties": {}},
        ),
        types.FunctionDeclaration(
            name="create_patient_profile",
            description="Create a new patient profile under this family phone number.",
            parameters_json_schema={
                "type": "object",
                "required": ["full_name", "age_years", "gender"],
                "properties": {
                    "full_name": {"type": "string"},
                    "age_years": {"type": "integer"},
                    "gender": {"type": "string"},
                    "is_minor": {"type": "boolean"},
                    "guardian_patient_id": {"type": "string"},
                    "consent_given": {"type": "boolean"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="check_followup_and_package",
            description="Check free follow-up eligibility and active treatment package sessions.",
            parameters_json_schema={
                "type": "object",
                "required": ["patient_id", "doctor_id"],
                "properties": {
                    "patient_id": {"type": "string"},
                    "doctor_id": {"type": "string"},
                    "treatment_id": {"type": "string"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="lock_slot",
            description="Place a 3-minute atomic hold on a slot before confirmation.",
            parameters_json_schema={
                "type": "object",
                "required": ["patient_id", "doctor_id", "slot_start"],
                "properties": {
                    "patient_id": {"type": "string"},
                    "doctor_id": {"type": "string"},
                    "slot_start": {"type": "string", "description": "ISO 8601 datetime"},
                    "treatment_id": {"type": "string"},
                    "intake_json": {"type": "object"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="confirm_booking",
            description="Confirm a locked appointment.",
            parameters_json_schema={
                "type": "object",
                "required": ["appointment_id"],
                "properties": {
                    "appointment_id": {"type": "string"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="reschedule_or_cancel",
            description="Cancel or reschedule an existing appointment.",
            parameters_json_schema={
                "type": "object",
                "required": ["appointment_id", "action"],
                "properties": {
                    "appointment_id": {"type": "string"},
                    "action": {"type": "string", "enum": ["cancel", "reschedule"]},
                    "new_slot_start": {"type": "string"},
                    "reason": {"type": "string"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="get_live_queue_status",
            description="Fetch live OPD token progress and estimated wait time.",
            parameters_json_schema={
                "type": "object",
                "required": ["doctor_id"],
                "properties": {
                    "doctor_id": {"type": "string"},
                    "appointment_id": {"type": "string"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="handoff_to_human",
            description="Pause AI and escalate conversation to clinic front-desk staff.",
            parameters_json_schema={
                "type": "object",
                "required": ["reason", "summary"],
                "properties": {
                    "reason": {"type": "string"},
                    "summary": {"type": "string"},
                },
            },
        ),
        types.FunctionDeclaration(
            name="search_clinic_faqs",
            description="Search clinic policies, timings, parking, insurance/TPA, and prep instructions.",
            parameters_json_schema={
                "type": "object",
                "required": ["query"],
                "properties": {"query": {"type": "string"}},
            },
        ),
    ]
    if role == "staff":
        decls.extend([
            types.FunctionDeclaration(
                name="staff_onboard_clinic_or_doctor",
                description="Staff-only: create a new clinic, add a doctor, or add a treatment by voice.",
                parameters_json_schema={
                    "type": "object",
                    "properties": {
                        "clinic_name": {"type": "string"},
                        "specialty_pack": {"type": "string"},
                        "doctor_name": {"type": "string"},
                        "doctor_specialty": {"type": "string"},
                        "consultation_fee": {"type": "integer"},
                        "treatment_name": {"type": "string"},
                        "price_min": {"type": "integer"},
                        "price_max": {"type": "integer"},
                        "duration_mins": {"type": "integer"},
                    },
                },
            ),
            types.FunctionDeclaration(
                name="staff_manage_queue",
                description="Staff-only: add a walk-in token or update token status (add_walkin, start, hold, done, skip).",
                parameters_json_schema={
                    "type": "object",
                    "required": ["action"],
                    "properties": {
                        "action": {"type": "string", "enum": ["add_walkin", "start", "hold", "done", "skip"]},
                        "doctor_id": {"type": "string"},
                        "walkin_name": {"type": "string"},
                        "priority": {"type": "string", "enum": ["normal", "senior", "emergency"]},
                        "token_number": {"type": "integer"},
                    },
                },
            ),
            types.FunctionDeclaration(
                name="staff_manage_handoffs",
                description="Staff-only: list paused chats or resume AI for a patient phone number.",
                parameters_json_schema={
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "resume"]},
                        "phone_e164": {"type": "string"},
                    },
                },
            ),
        ])
    return decls


async def _dispatch_tool(ctx: SessionContext, name: str, args: dict[str, Any], role: str = "patient") -> dict[str, Any]:
    if name == "get_doctors_and_treatments":
        return await agent_tools.get_doctors_and_treatments(ctx, **args)
    if name == "check_slots":
        return await agent_tools.check_slots(
            ctx,
            doctor_id=UUID(args["doctor_id"]),
            date_str=args["date_str"],
            duration_mins=args.get("duration_mins", 15),
        )
    if name == "list_family_patients":
        return await agent_tools.list_family_patients(ctx)
    if name == "create_patient_profile":
        return await agent_tools.create_patient_profile(
            ctx,
            full_name=args["full_name"],
            age_years=args["age_years"],
            gender=args["gender"],
            is_minor=args.get("is_minor", False),
            guardian_patient_id=UUID(args["guardian_patient_id"]) if args.get("guardian_patient_id") else None,
            consent_given=args.get("consent_given", True),
        )
    if name == "check_followup_and_package":
        return await agent_tools.check_followup_and_package(
            ctx,
            patient_id=UUID(args["patient_id"]),
            doctor_id=UUID(args["doctor_id"]),
            treatment_id=UUID(args["treatment_id"]) if args.get("treatment_id") else None,
        )
    if name == "lock_slot":
        return await agent_tools.lock_slot(
            ctx,
            patient_id=UUID(args["patient_id"]),
            doctor_id=UUID(args["doctor_id"]),
            slot_start=datetime.fromisoformat(args["slot_start"]),
            treatment_id=UUID(args["treatment_id"]) if args.get("treatment_id") else None,
            intake_json=args.get("intake_json"),
        )
    if name == "confirm_booking":
        return await agent_tools.confirm_booking(
            ctx,
            appointment_id=UUID(args["appointment_id"]),
        )
    if name == "reschedule_or_cancel":
        return await agent_tools.reschedule_or_cancel(
            ctx,
            appointment_id=UUID(args["appointment_id"]),
            action=args["action"],
            new_slot_start=datetime.fromisoformat(args["new_slot_start"]) if args.get("new_slot_start") else None,
            reason=args.get("reason"),
        )
    if name == "get_live_queue_status":
        return await agent_tools.get_live_queue_status(
            ctx,
            doctor_id=UUID(args["doctor_id"]),
            appointment_id=UUID(args["appointment_id"]) if args.get("appointment_id") else None,
        )
    if name == "handoff_to_human":
        return await agent_tools.handoff_to_human(ctx, reason=args["reason"], summary=args["summary"])
    if name == "search_clinic_faqs":
        faqs = await search_clinic_faqs(ctx.clinic_id, query=args["query"])
        return agent_tools.ok({"faqs": faqs})
    if role == "staff":
        if name == "staff_onboard_clinic_or_doctor":
            return await agent_tools.staff_onboard_clinic_or_doctor(ctx, **args)
        if name == "staff_manage_queue":
            return await agent_tools.staff_manage_queue(
                ctx,
                action=args["action"],
                doctor_id=UUID(args["doctor_id"]) if args.get("doctor_id") else None,
                walkin_name=args.get("walkin_name"),
                priority=args.get("priority", "normal"),
                token_number=args.get("token_number"),
            )
        if name == "staff_manage_handoffs":
            return await agent_tools.staff_manage_handoffs(
                ctx,
                action=args.get("action", "list"),
                phone_e164=args.get("phone_e164"),
            )
    return agent_tools.fail("UNKNOWN_TOOL", f"Unknown tool: {name}")


async def handle_turn(clinic_id: UUID, phone_e164: str, user_message: str, role: str = "patient") -> dict[str, Any]:
    async with get_system_conn() as conn:
        clinic = await conn.fetchrow(
            "SELECT id, name, specialty_pack, timezone, shadow_mode FROM clinics WHERE id = $1",
            clinic_id,
        )
        if not clinic:
            return {"reply": None, "error": "Clinic not found"}

    async with get_tenant_conn(clinic_id) as conn:
        family_id = await conn.fetchval(
            """
            INSERT INTO family_accounts (clinic_id, phone_e164)
            VALUES ($1, $2)
            ON CONFLICT (clinic_id, phone_e164) DO UPDATE SET phone_e164 = EXCLUDED.phone_e164
            RETURNING id
            """,
            clinic_id, phone_e164,
        )
        session = await conn.fetchrow(
            """
            INSERT INTO conversation_sessions (clinic_id, family_account_id, channel)
            VALUES ($1, $2, 'whatsapp')
            ON CONFLICT (clinic_id, family_account_id, channel)
            DO UPDATE SET last_message_at = now()
            RETURNING ai_paused, ai_paused_until, rolling_summary
            """,
            clinic_id, family_id,
        )

    if session["ai_paused"] and (
        session["ai_paused_until"] is None
        or session["ai_paused_until"] > datetime.now(session["ai_paused_until"].tzinfo)
    ):
        return {"reply": None, "ai_paused": True}

    ctx = SessionContext(clinic_id=clinic_id, family_account_id=family_id, turn_id=str(uuid.uuid4()))

    async def _save_msg(msg_role: str, text: str, rf_cat: str | None = None, trace: list[dict[str, Any]] | None = None):
        async with get_tenant_conn(clinic_id) as conn:
            await conn.execute(
                """
                INSERT INTO chat_messages (clinic_id, family_account_id, role, content, red_flag, tool_trace_json)
                VALUES ($1, $2, $3, $4, $5, $6::jsonb)
                """,
                clinic_id, family_id, msg_role, text, rf_cat, json.dumps(trace or []),
            )

    await _save_msg("user", user_message)

    # Always-on Stage 4 Red-Flag Gate before LLM
    rf = check_red_flags(user_message)
    if rf.triggered:
        await agent_tools.trigger_red_flag_escalation(ctx, rf.category or "urgent", user_message)
        urgent_reply = (
            "URGENT: Yeh symptoms emergency ho sakte hain. Kripya turant nearest emergency / "
            "108 ambulance par call karein. Maine clinic ke on-duty staff ko bhi alert bhej diya hai."
        )
        await _save_msg("agent", urgent_reply, rf_cat=rf.category, trace=[{"tool": "trigger_red_flag_escalation", "ok": True}])
        return {
            "reply": urgent_reply,
            "red_flag": rf.category,
            "tool_trace": [{"tool": "trigger_red_flag_escalation", "ok": True}],
        }

    if not settings.gemini_api_key:
        return {"reply": "GEMINI_API_KEY .env mein set nahi hai.", "shadow_mode": clinic["shadow_mode"]}

    client = genai.Client(api_key=settings.gemini_api_key)
    sys_prompt = SYSTEM_PROMPT.format(
        clinic_name=clinic["name"],
        specialty_pack=clinic["specialty_pack"],
        timezone=clinic["timezone"],
        now_local=datetime.now().isoformat(timespec="minutes"),
    )
    if role == "staff":
        sys_prompt += STAFF_PROMPT_ADDON

    contents: list[Any] = []
    if session["rolling_summary"]:
        contents.append(f"Previous context: {session['rolling_summary']}")
    contents.append(user_message)

    config = types.GenerateContentConfig(
        system_instruction=sys_prompt,
        tools=[types.Tool(function_declarations=_build_tool_declarations(role=role))],
        temperature=0.2,
    )

    reply_text = ""
    tool_trace: list[dict[str, Any]] = []
    for _ in range(5):
        response = client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=contents,
            config=config,
        )
        if not response.function_calls:
            reply_text = response.text or ""
            break

        contents.append(response.candidates[0].content)
        tool_parts: list[types.Part] = []
        for fc in response.function_calls:
            result = await _dispatch_tool(ctx, fc.name, dict(fc.args or {}), role=role)
            tool_trace.append({"tool": fc.name, "ok": bool(result.get("ok"))})
            tool_parts.append(types.Part.from_function_response(name=fc.name, response=result))
        contents.append(types.Content(role="user", parts=tool_parts))

    await _save_msg("agent", reply_text, trace=tool_trace)
    return {"reply": reply_text, "shadow_mode": clinic["shadow_mode"], "tool_trace": tool_trace}
