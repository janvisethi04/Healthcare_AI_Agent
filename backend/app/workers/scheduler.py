import asyncio
import json
import logging

from app.channels.whatsapp_sender import send_whatsapp_template
from app.core.db import get_system_conn

logger = logging.getLogger(__name__)


async def run_scheduler_loop() -> None:
    """
    Runs every 60s to:
    1. Expire stale `slot_locked` holds cleanly as `lock_expired`.
    2. Dispatch 24h appointment reminders (Utility WABA template).
    3. Log 30-min `on_hold` queue nudges for receptionists.
    """
    while True:
        try:
            async with get_system_conn() as conn:
                # 1. Release expired slot locks
                await conn.execute(
                    """
                    UPDATE appointments
                    SET status = 'lock_expired', updated_at = now()
                    WHERE status = 'slot_locked' AND lock_expires_at < now()
                    """
                )

                # 2. 24h Reminders (appointments 23-24h away, not yet reminded)
                due_24h = await conn.fetch(
                    """
                    SELECT a.id, a.clinic_id, a.slot_start, c.waba_phone_id, c.shadow_mode,
                           d.name AS doctor_name, p.full_name AS patient_name,
                           fa.phone_e164, fa.opted_out
                    FROM appointments a
                    JOIN clinics c ON c.id = a.clinic_id
                    JOIN doctors d ON d.id = a.doctor_id
                    JOIN patients p ON p.id = a.patient_id
                    JOIN family_accounts fa ON fa.id = p.family_account_id
                    WHERE a.status = 'confirmed'
                      AND a.slot_start BETWEEN now() + interval '23 hours' AND now() + interval '24 hours'
                      AND COALESCE((a.intake_json->>'reminded_24h')::boolean, FALSE) = FALSE
                      AND fa.opted_out = FALSE
                    LIMIT 25
                    """
                )

                for row in due_24h:
                    if row["waba_phone_id"]:
                        await send_whatsapp_template(
                            waba_phone_id=row["waba_phone_id"],
                            to_phone=row["phone_e164"],
                            template_name="clinic_appt_reminder_v1",
                            body_params=[
                                row["patient_name"],
                                row["doctor_name"],
                                row["slot_start"].strftime("%d %b, %I:%M %p"),
                            ],
                            shadow_mode=row["shadow_mode"],
                        )
                    await conn.execute(
                        """
                        UPDATE appointments
                        SET intake_json = COALESCE(intake_json, '{}'::jsonb) || '{"reminded_24h": true}'::jsonb
                        WHERE id = $1
                        """,
                        row["id"],
                    )

                # 3. 30-min on_hold queue nudge
                stale_holds = await conn.fetch(
                    """
                    SELECT id, clinic_id, token_number
                    FROM queue_tokens
                    WHERE status = 'on_hold'
                      AND held_at < now() - interval '30 minutes'
                      AND queue_date = CURRENT_DATE
                    """
                )
                for h in stale_holds:
                    await conn.execute(
                        """
                        INSERT INTO audit_logs (clinic_id, actor_type, event_type, entity_type, entity_id, payload_json)
                        SELECT $1, 'system', 'HOLD_TIMEOUT_NUDGE', 'queue_token', $2, $3::jsonb
                        WHERE NOT EXISTS (
                          SELECT 1 FROM audit_logs
                          WHERE entity_id = $2 AND event_type = 'HOLD_TIMEOUT_NUDGE'
                            AND created_at > now() - interval '1 hour'
                        )
                        """,
                        h["clinic_id"],
                        h["id"],
                        json.dumps({"token_number": h["token_number"]}),
                    )
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.exception("Scheduler loop error: %s", exc)

        await asyncio.sleep(60)
