import hashlib
import json
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Any
from uuid import UUID
from zoneinfo import ZoneInfo

import asyncpg

from app.core.db import get_system_conn, get_tenant_conn


@dataclass(frozen=True)
class SessionContext:
    clinic_id: UUID
    family_account_id: UUID
    turn_id: str


def ok(data: Any) -> dict[str, Any]:
    return {"ok": True, "data": data, "error_code": None, "user_safe_message": None}


def fail(code: str, msg: str) -> dict[str, Any]:
    return {"ok": False, "data": None, "error_code": code, "user_safe_message": msg}


async def get_doctors_and_treatments(
    ctx: SessionContext,
    specialty: str | None = None,
    search_query: str | None = None,
) -> dict[str, Any]:
    async with get_tenant_conn(ctx.clinic_id) as conn:
        doctors = await conn.fetch(
            """
            SELECT id, name, specialty, consultation_fee, followup_fee, avg_consult_mins
            FROM doctors
            WHERE is_active = TRUE
              AND ($1::text IS NULL OR specialty ILIKE '%' || $1 || '%')
              AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR specialty ILIKE '%' || $2 || '%')
            ORDER BY name ASC
            """,
            specialty,
            search_query,
        )
        treatments = await conn.fetch(
            """
            SELECT id, name, category, price_min, price_max, duration_mins, prep_instructions
            FROM treatments
            WHERE is_active = TRUE
              AND ($1::text IS NULL OR name ILIKE '%' || $1 || '%' OR category ILIKE '%' || $1 || '%')
            ORDER BY name ASC
            """,
            search_query,
        )
        return ok({
            "doctors": [ {**dict(r), "id": str(r["id"])} for r in doctors ],
            "treatments": [ {**dict(r), "id": str(r["id"])} for r in treatments ],
        })


async def check_slots(
    ctx: SessionContext,
    doctor_id: UUID,
    date_str: str,
    duration_mins: int = 15,
) -> dict[str, Any]:
    try:
        target_date = date.fromisoformat(date_str)
    except ValueError:
        return fail("INVALID_DATE", "Date format YYYY-MM-DD hona chahiye.")

    async with get_tenant_conn(ctx.clinic_id) as conn:
        tz_name = await conn.fetchval("SELECT timezone FROM clinics WHERE id = $1", ctx.clinic_id) or "Asia/Kolkata"
        tz = ZoneInfo(tz_name)

        doc_exists = await conn.fetchval("SELECT 1 FROM doctors WHERE id = $1 AND is_active = TRUE", doctor_id)
        if not doc_exists:
            return fail("DOCTOR_NOT_FOUND", "Doctor nahi mila.")

        day_start = datetime.combine(target_date, time(0, 0), tzinfo=tz)
        day_end = day_start + timedelta(days=1)

        busy_rows = await conn.fetch(
            """
            SELECT slot_start, slot_end
            FROM appointments
            WHERE doctor_id = $1
              AND slot_start >= $2 AND slot_start < $3
              AND status IN ('slot_locked', 'payment_pending', 'confirmed', 'checked_in', 'in_consultation')
            """,
            doctor_id,
            day_start,
            day_end,
        )

        # Default OPD windows: 09:00-13:00 and 16:00-20:00
        windows = [(time(9, 0), time(13, 0)), (time(16, 0), time(20, 0))]
        now_local = datetime.now(tz)
        available: list[dict[str, str]] = []
        step = timedelta(minutes=duration_mins)

        for w_start, w_end in windows:
            cursor = datetime.combine(target_date, w_start, tzinfo=tz)
            limit = datetime.combine(target_date, w_end, tzinfo=tz)
            while cursor + step <= limit:
                cand_end = cursor + step
                if cursor > now_local + timedelta(minutes=10):
                    overlaps = any(
                        not (cand_end <= b["slot_start"] or cursor >= b["slot_end"])
                        for b in busy_rows
                    )
                    if not overlaps:
                        available.append({
                            "slot_start": cursor.isoformat(),
                            "label": cursor.strftime("%I:%M %p"),
                        })
                cursor += step

        return ok({"date": date_str, "duration_mins": duration_mins, "available_slots": available[:16]})


async def list_family_patients(ctx: SessionContext) -> dict[str, Any]:
    async with get_tenant_conn(ctx.clinic_id) as conn:
        rows = await conn.fetch(
            """
            SELECT id, full_name, age_years, gender, is_minor
            FROM patients
            WHERE family_account_id = $1
            ORDER BY created_at ASC
            """,
            ctx.family_account_id,
        )
        return ok([{**dict(r), "id": str(r["id"])} for r in rows])


async def create_patient_profile(
    ctx: SessionContext,
    full_name: str,
    age_years: int,
    gender: str,
    is_minor: bool = False,
    guardian_patient_id: UUID | None = None,
    consent_given: bool = True,
) -> dict[str, Any]:
    if is_minor and (guardian_patient_id is None or not consent_given):
        return fail("MINOR_CONSENT_REQUIRED", "Minor profile ke liye parent/guardian details aur consent zaroori hai.")

    async with get_tenant_conn(ctx.clinic_id) as conn:
        row = await conn.fetchrow(
            """
            INSERT INTO patients (
              clinic_id, family_account_id, full_name, age_years, gender,
              is_minor, guardian_patient_id, consent_given, consent_timestamp
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 THEN now() ELSE NULL END)
            RETURNING id, full_name, is_minor
            """,
            ctx.clinic_id, ctx.family_account_id, full_name, age_years, gender,
            is_minor, guardian_patient_id, consent_given,
        )
        data = dict(row)
        data["id"] = str(data["id"])
        return ok(data)


async def check_followup_and_package(
    ctx: SessionContext,
    patient_id: UUID,
    doctor_id: UUID,
    treatment_id: UUID | None = None,
) -> dict[str, Any]:
    async with get_tenant_conn(ctx.clinic_id) as conn:
        owns = await conn.fetchval(
            "SELECT 1 FROM patients WHERE id = $1 AND family_account_id = $2",
            patient_id, ctx.family_account_id,
        )
        if not owns:
            return fail("UNAUTHORIZED_PATIENT", "Patient profile is not linked to your account.")

        clinic_free_days = await conn.fetchval("SELECT followup_free_days FROM clinics WHERE id = $1", ctx.clinic_id) or 7
        doc = await conn.fetchrow("SELECT consultation_fee, followup_fee FROM doctors WHERE id = $1", doctor_id)
        if not doc:
            return fail("DOCTOR_NOT_FOUND", "Doctor nahi mila.")

        last_visit = await conn.fetchval(
            """
            SELECT MAX(slot_start) FROM appointments
            WHERE patient_id = $1 AND doctor_id = $2 AND status = 'completed'
            """,
            patient_id, doctor_id,
        )
        is_free_followup = bool(
            last_visit and (datetime.now(last_visit.tzinfo) - last_visit).days <= clinic_free_days
        )

        active_pkg = None
        if treatment_id:
            pkg = await conn.fetchrow(
                """
                SELECT id, total_sessions, used_sessions
                FROM patient_packages
                WHERE patient_id = $1 AND treatment_id = $2 AND status = 'active'
                  AND used_sessions < total_sessions
                  AND (expires_at IS NULL OR expires_at > now())
                LIMIT 1
                """,
                patient_id, treatment_id,
            )
            if pkg:
                active_pkg = {
                    "package_id": str(pkg["id"]),
                    "remaining_sessions": pkg["total_sessions"] - pkg["used_sessions"],
                }

        return ok({
            "is_free_followup": is_free_followup,
            "consultation_fee": 0 if is_free_followup else doc["consultation_fee"],
            "active_package": active_pkg,
        })


async def lock_slot(
    ctx: SessionContext,
    patient_id: UUID,
    doctor_id: UUID,
    slot_start: datetime,
    treatment_id: UUID | None = None,
    intake_json: dict[str, Any] | None = None,
) -> dict[str, Any]:
    async with get_tenant_conn(ctx.clinic_id) as conn:
        owns = await conn.fetchval(
            "SELECT 1 FROM patients WHERE id = $1 AND family_account_id = $2",
            patient_id, ctx.family_account_id,
        )
        if not owns:
            return fail("UNAUTHORIZED_PATIENT", "Selected patient profile is not linked to your account.")

        duration_mins = 15
        if treatment_id:
            t_dur = await conn.fetchval("SELECT duration_mins FROM treatments WHERE id = $1", treatment_id)
            if t_dur:
                duration_mins = t_dur
        else:
            d_dur = await conn.fetchval("SELECT avg_consult_mins FROM doctors WHERE id = $1", doctor_id)
            if d_dur:
                duration_mins = d_dur

        slot_end = slot_start + timedelta(minutes=duration_mins)
        idem_raw = f"{ctx.turn_id}:{doctor_id}:{slot_start.isoformat()}"
        idempotency_key = hashlib.sha256(idem_raw.encode()).hexdigest()[:32]

        await conn.execute(
            """
            UPDATE appointments
            SET status = 'lock_expired', updated_at = now()
            WHERE doctor_id = $1 AND status = 'slot_locked' AND lock_expires_at < now()
            """,
            doctor_id,
        )

        try:
            row = await conn.fetchrow(
                """
                INSERT INTO appointments (
                  clinic_id, patient_id, doctor_id, treatment_id,
                  slot_start, slot_end, status, lock_expires_at, intake_json, idempotency_key
                )
                VALUES ($1, $2, $3, $4, $5, $6, 'slot_locked', now() + interval '3 minutes', $7::jsonb, $8)
                RETURNING id, slot_start, slot_end, lock_expires_at
                """,
                ctx.clinic_id, patient_id, doctor_id, treatment_id,
                slot_start, slot_end, json.dumps(intake_json or {}), idempotency_key,
            )
            return ok({
                "appointment_id": str(row["id"]),
                "slot_start": row["slot_start"].isoformat(),
                "slot_end": row["slot_end"].isoformat(),
                "lock_expires_at": row["lock_expires_at"].isoformat(),
            })
        except asyncpg.ExclusionViolationError:
            return fail("SLOT_TAKEN", "Yeh slot abhi-abhi book ho gaya hai. Kripya koi aur time chunein.")


async def confirm_booking(
    ctx: SessionContext,
    appointment_id: UUID,
) -> dict[str, Any]:
    """
    Re-verifies ownership, lock expiry, free follow-up window, and package balance
    inside the DB transaction—never trusts LLM claims blindly.
    """
    async with get_tenant_conn(ctx.clinic_id) as conn:
        appt = await conn.fetchrow(
            """
            SELECT a.*, p.family_account_id, d.consultation_fee, c.followup_free_days
            FROM appointments a
            JOIN patients p ON p.id = a.patient_id
            JOIN doctors d ON d.id = a.doctor_id
            JOIN clinics c ON c.id = a.clinic_id
            WHERE a.id = $1
            FOR UPDATE OF a
            """,
            appointment_id,
        )
        if not appt or appt["family_account_id"] != ctx.family_account_id:
            return fail("NOT_FOUND", "Appointment nahi mila.")

        if appt["status"] != "slot_locked":
            return fail("INVALID_STATE", f"Appointment state '{appt['status']}' confirm nahi ho sakti.")

        if appt["lock_expires_at"] and appt["lock_expires_at"] < datetime.now(appt["lock_expires_at"].tzinfo):
            await conn.execute("UPDATE appointments SET status = 'lock_expired' WHERE id = $1", appointment_id)
            return fail("LOCK_EXPIRED", "3-minute slot hold expire ho gaya hai. Kripya slot dobara select karein.")

        # Re-verify free follow-up & package inside DB transaction
        last_visit = await conn.fetchval(
            """
            SELECT MAX(slot_start) FROM appointments
            WHERE patient_id = $1 AND doctor_id = $2 AND status = 'completed'
            """,
            appt["patient_id"], appt["doctor_id"],
        )
        is_free = bool(last_visit and (datetime.now(last_visit.tzinfo) - last_visit).days <= appt["followup_free_days"])

        fee_amount = 0 if is_free else appt["consultation_fee"]
        package_id = None

        if not is_free and appt["treatment_id"]:
            pkg = await conn.fetchrow(
                """
                SELECT id FROM patient_packages
                WHERE patient_id = $1 AND treatment_id = $2 AND status = 'active'
                  AND used_sessions < total_sessions
                  AND (expires_at IS NULL OR expires_at > now())
                FOR UPDATE
                LIMIT 1
                """,
                appt["patient_id"], appt["treatment_id"],
            )
            if pkg:
                package_id = pkg["id"]
                fee_amount = 0
                await conn.execute(
                    "UPDATE patient_packages SET used_sessions = used_sessions + 1 WHERE id = $1",
                    package_id,
                )

        new_status = "confirmed"

        await conn.execute(
            """
            UPDATE appointments
            SET status = $2,
                is_free_followup = $3,
                fee_amount = $4,
                package_id = $5,
                updated_at = now()
            WHERE id = $1
            """,
            appointment_id, new_status, is_free, fee_amount, package_id,
        )

        return ok({
            "appointment_id": str(appointment_id),
            "status": new_status,
            "fee_amount": fee_amount,
            "is_free_followup": is_free,
            "used_package": package_id is not None,
        })


async def reschedule_or_cancel(
    ctx: SessionContext,
    appointment_id: UUID,
    action: str,
    new_slot_start: datetime | None = None,
    reason: str | None = None,
) -> dict[str, Any]:
    if action not in ("cancel", "reschedule"):
        return fail("INVALID_ACTION", "Action 'cancel' ya 'reschedule' hona chahiye.")
    if action == "reschedule" and new_slot_start is None:
        return fail("NEW_SLOT_REQUIRED", "Reschedule karne ke liye naya slot time batayein.")

    async with get_tenant_conn(ctx.clinic_id) as conn:
        appt = await conn.fetchrow(
            """
            SELECT a.*, p.family_account_id
            FROM appointments a
            JOIN patients p ON p.id = a.patient_id
            WHERE a.id = $1
            FOR UPDATE OF a
            """,
            appointment_id,
        )
        if not appt or appt["family_account_id"] != ctx.family_account_id:
            return fail("NOT_FOUND", "Appointment nahi mila.")

        if action == "cancel":
            await conn.execute(
                "UPDATE appointments SET status = 'cancelled_by_patient', updated_at = now() WHERE id = $1",
                appointment_id,
            )
            return ok({"appointment_id": str(appointment_id), "status": "cancelled_by_patient"})

        # Reschedule: lock/insert new slot FIRST, then mark old as rescheduled
        duration = appt["slot_end"] - appt["slot_start"]
        new_end = new_slot_start + duration
        try:
            new_row = await conn.fetchrow(
                """
                INSERT INTO appointments (
                  clinic_id, patient_id, doctor_id, treatment_id,
                  slot_start, slot_end, status, fee_amount, intake_json
                )
                VALUES ($1, $2, $3, $4, $5, $6, 'confirmed', $7, $8)
                RETURNING id, slot_start, slot_end
                """,
                ctx.clinic_id, appt["patient_id"], appt["doctor_id"], appt["treatment_id"],
                new_slot_start, new_end, appt["fee_amount"], appt["intake_json"],
            )
        except asyncpg.ExclusionViolationError:
            return fail("SLOT_TAKEN", "Naya slot available nahi hai. Kripya koi aur time chunein.")

        await conn.execute(
            "UPDATE appointments SET status = 'rescheduled', updated_at = now() WHERE id = $1",
            appointment_id,
        )
        return ok({
            "old_appointment_id": str(appointment_id),
            "new_appointment_id": str(new_row["id"]),
            "slot_start": new_row["slot_start"].isoformat(),
            "status": "confirmed",
        })


async def get_live_queue_status(
    ctx: SessionContext,
    doctor_id: UUID,
    appointment_id: UUID | None = None,
) -> dict[str, Any]:
    async with get_tenant_conn(ctx.clinic_id) as conn:
        avg_mins = await conn.fetchval("SELECT avg_consult_mins FROM doctors WHERE id = $1", doctor_id) or 15
        rows = await conn.fetch(
            """
            SELECT token_number, status, appointment_id
            FROM queue_tokens
            WHERE doctor_id = $1 AND queue_date = CURRENT_DATE
              AND status IN ('waiting', 'in_consultation')
            ORDER BY
              CASE priority WHEN 'emergency' THEN 1 WHEN 'senior' THEN 2 ELSE 3 END,
              token_number ASC
            """,
            doctor_id,
        )
        current_token = next((r["token_number"] for r in rows if r["status"] == "in_consultation"), None)
        waiting_count = sum(1 for r in rows if r["status"] == "waiting")
        my_token = next((r["token_number"] for r in rows if appointment_id and r["appointment_id"] == appointment_id), None)

        return ok({
            "current_token": current_token,
            "waiting_ahead": waiting_count,
            "your_token": my_token,
            "estimated_wait_mins": waiting_count * avg_mins,
        })


async def trigger_red_flag_escalation(
    ctx: SessionContext,
    red_flag_category: str,
    summary: str,
    patient_id: UUID | None = None,
) -> dict[str, Any]:
    async with get_tenant_conn(ctx.clinic_id) as conn:
        await conn.execute(
            """
            INSERT INTO audit_logs (clinic_id, actor_type, actor_id, event_type, entity_type, entity_id, payload_json)
            VALUES ($1, 'ai', $2, 'RED_FLAG_ESCALATION', 'patient', $3, $4::jsonb)
            """,
            ctx.clinic_id,
            str(ctx.family_account_id),
            patient_id,
            json.dumps({"category": red_flag_category, "summary": summary}),
        )
    return ok({"escalated": True, "emergency_number": "108"})


async def handoff_to_human(
    ctx: SessionContext,
    reason: str,
    summary: str,
) -> dict[str, Any]:
    async with get_tenant_conn(ctx.clinic_id) as conn:
        await conn.execute(
            """
            UPDATE conversation_sessions
            SET ai_paused = TRUE, ai_paused_until = now() + interval '30 minutes'
            WHERE family_account_id = $1
            """,
            ctx.family_account_id,
        )
        await conn.execute(
            """
            INSERT INTO audit_logs (clinic_id, actor_type, actor_id, event_type, payload_json)
            VALUES ($1, 'ai', $2, 'HUMAN_HANDOFF', $3::jsonb)
            """,
            ctx.clinic_id,
            str(ctx.family_account_id),
            json.dumps({"reason": reason, "summary": summary}),
        )
    return ok({"ai_paused": True})


async def staff_onboard_clinic_or_doctor(
    ctx: SessionContext,
    clinic_name: str | None = None,
    specialty_pack: str = "general_opd",
    doctor_name: str | None = None,
    doctor_specialty: str = "General",
    consultation_fee: int = 500,
    treatment_name: str | None = None,
    price_min: int = 500,
    price_max: int = 1500,
    duration_mins: int = 20,
) -> dict[str, Any]:
    """Staff-only voice tool: create a clinic, doctor, or treatment by speaking."""
    import re
    target_clinic_id = ctx.clinic_id
    created: dict[str, Any] = {}

    if clinic_name:
        slug = re.sub(r"[^a-z0-9]+", "-", clinic_name.lower()).strip("-")[:40] or "clinic"
        async with get_system_conn() as conn:
            target_clinic_id = await conn.fetchval(
                """
                INSERT INTO clinics (name, slug, specialty_pack, shadow_mode)
                VALUES ($1, $2 || '-' || substr(gen_random_uuid()::text, 1, 6), $3, TRUE)
                RETURNING id
                """,
                clinic_name, slug, specialty_pack,
            )
            created["clinic_id"] = str(target_clinic_id)
            created["clinic_name"] = clinic_name

    async with get_tenant_conn(target_clinic_id) as conn:
        if doctor_name:
            doc_id = await conn.fetchval(
                """
                INSERT INTO doctors (clinic_id, name, specialty, consultation_fee, followup_fee, avg_consult_mins)
                VALUES ($1, $2, $3, $4, 0, 15)
                RETURNING id
                """,
                target_clinic_id, doctor_name, doctor_specialty, consultation_fee,
            )
            created["doctor_id"] = str(doc_id)
            created["doctor_name"] = doctor_name

        if treatment_name:
            tr_id = await conn.fetchval(
                """
                INSERT INTO treatments (clinic_id, name, category, price_min, price_max, duration_mins)
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING id
                """,
                target_clinic_id, treatment_name, specialty_pack, price_min, price_max, duration_mins,
            )
            created["treatment_id"] = str(tr_id)
            created["treatment_name"] = treatment_name

        await conn.execute(
            """
            INSERT INTO audit_logs (clinic_id, actor_type, event_type, payload_json)
            VALUES ($1, 'staff_voice', 'VOICE_ONBOARDING', $2::jsonb)
            """,
            target_clinic_id, json.dumps(created),
        )
    return ok(created)


async def staff_manage_queue(
    ctx: SessionContext,
    action: str,
    doctor_id: UUID | None = None,
    walkin_name: str | None = None,
    priority: str = "normal",
    token_number: int | None = None,
) -> dict[str, Any]:
    """
    Staff-only voice tool: add walk-in token or update token status
    (action: 'add_walkin', 'start', 'hold', 'done', 'skip').
    """
    async with get_tenant_conn(ctx.clinic_id) as conn:
        if not doctor_id:
            doctor_id = await conn.fetchval("SELECT id FROM doctors WHERE is_active = TRUE ORDER BY name LIMIT 1")
        if not doctor_id:
            return fail("NO_DOCTOR", "Clinic mein koi active doctor nahi hai.")

        if action == "add_walkin":
            next_num = await conn.fetchval(
                "SELECT COALESCE(MAX(token_number), 0) + 1 FROM queue_tokens WHERE doctor_id = $1 AND queue_date = CURRENT_DATE",
                doctor_id,
            )
            prio = priority if priority in ("normal", "senior", "emergency") else "normal"
            row = await conn.fetchrow(
                """
                INSERT INTO queue_tokens (clinic_id, doctor_id, token_number, walkin_name, priority)
                VALUES ($1, $2, $3, $4, $5)
                RETURNING id, token_number, walkin_name, priority, status
                """,
                ctx.clinic_id, doctor_id, next_num, walkin_name or "Walk-In Patient", prio,
            )
            await conn.execute(
                "INSERT INTO audit_logs (clinic_id, actor_type, event_type, payload_json) VALUES ($1, 'staff_voice', 'VOICE_WALKIN_ADDED', $2::jsonb)",
                ctx.clinic_id, json.dumps({"token_number": row["token_number"], "name": row["walkin_name"]}),
            )
            return ok({**dict(row), "id": str(row["id"])})

        status_map = {
            "start": "in_consultation",
            "hold": "on_hold",
            "done": "completed",
            "skip": "skipped",
        }
        new_status = status_map.get(action)
        if not new_status or token_number is None:
            return fail("INVALID_QUEUE_CMD", "Valid action (add_walkin/start/hold/done/skip) aur token_number batayein.")

        row = await conn.fetchrow(
            """
            UPDATE queue_tokens
            SET status = $3::queue_status,
                held_at = CASE WHEN $3 = 'on_hold' THEN now() ELSE held_at END,
                started_at = CASE WHEN $3 = 'in_consultation' AND started_at IS NULL THEN now() ELSE started_at END,
                completed_at = CASE WHEN $3 = 'completed' THEN now() ELSE completed_at END
            WHERE doctor_id = $1 AND queue_date = CURRENT_DATE AND token_number = $2
            RETURNING id, token_number, status
            """,
            doctor_id, token_number, new_status,
        )
        if not row:
            return fail("TOKEN_NOT_FOUND", f"Token #{token_number} aaj ki queue mein nahi mila.")
        await conn.execute(
            "INSERT INTO audit_logs (clinic_id, actor_type, event_type, payload_json) VALUES ($1, 'staff_voice', 'VOICE_QUEUE_UPDATED', $2::jsonb)",
            ctx.clinic_id, json.dumps({"token_number": token_number, "status": new_status}),
        )
        return ok({**dict(row), "id": str(row["id"])})


async def staff_manage_handoffs(
    ctx: SessionContext,
    action: str = "list",
    phone_e164: str | None = None,
) -> dict[str, Any]:
    """Staff-only voice tool: list paused chats or resume AI for a phone number."""
    async with get_tenant_conn(ctx.clinic_id) as conn:
        if action == "resume" and phone_e164:
            updated = await conn.execute(
                """
                UPDATE conversation_sessions cs
                SET ai_paused = FALSE, ai_paused_until = NULL
                FROM family_accounts fa
                WHERE cs.family_account_id = fa.id AND fa.phone_e164 = $1
                """,
                phone_e164,
            )
            return ok({"resumed": True, "phone_e164": phone_e164, "result": updated})

        rows = await conn.fetch(
            """
            SELECT fa.phone_e164, cs.last_message_at
            FROM conversation_sessions cs
            JOIN family_accounts fa ON fa.id = cs.family_account_id
            WHERE cs.ai_paused = TRUE
            ORDER BY cs.last_message_at DESC
            LIMIT 10
            """
        )
        return ok({"paused_chats": [{**dict(r), "last_message_at": r["last_message_at"].isoformat()} for r in rows]})
