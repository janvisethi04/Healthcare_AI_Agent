import hashlib
import json
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Any
from uuid import UUID
from zoneinfo import ZoneInfo

import asyncpg

from app.core.db import get_tenant_conn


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
