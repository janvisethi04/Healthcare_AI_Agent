import asyncio
import logging

from app.agent.orchestrator import handle_turn
from app.channels.whatsapp_sender import send_whatsapp_text
from app.core.config import settings
from app.core.db import get_system_conn

logger = logging.getLogger(__name__)


async def run_debounce_loop() -> None:
    """
    Supabase-only background worker that batches rapid consecutive WhatsApp
    messages older than `debounce_seconds` into a single orchestrator turn
    and dispatches the reply via Meta WhatsApp Cloud API.
    """
    while True:
        try:
            async with get_system_conn() as conn:
                groups = await conn.fetch(
                    """
                    SELECT waba_phone_id, sender_phone
                    FROM inbound_buffer
                    WHERE processed = FALSE
                    GROUP BY waba_phone_id, sender_phone
                    HAVING MAX(received_at) <= now() - ($1 || ' seconds')::interval
                    LIMIT 10
                    """,
                    str(settings.debounce_seconds),
                )

                for grp in groups:
                    rows = await conn.fetch(
                        """
                        UPDATE inbound_buffer
                        SET processed = TRUE
                        WHERE waba_phone_id = $1 AND sender_phone = $2 AND processed = FALSE
                        RETURNING payload_json
                        """,
                        grp["waba_phone_id"],
                        grp["sender_phone"],
                    )
                    clinic = await conn.fetchrow(
                        "SELECT id, shadow_mode FROM clinics WHERE waba_phone_id = $1",
                        grp["waba_phone_id"],
                    )
                    if not clinic:
                        continue

                    texts = [
                        r["payload_json"].get("text", {}).get("body", "")
                        for r in rows
                        if isinstance(r["payload_json"], dict)
                    ]
                    combined = "\n".join(t for t in texts if t).strip()
                    if combined:
                        result = await handle_turn(clinic["id"], grp["sender_phone"], combined)
                        if result.get("reply"):
                            await send_whatsapp_text(
                                waba_phone_id=grp["waba_phone_id"],
                                to_phone=grp["sender_phone"],
                                body=result["reply"],
                                shadow_mode=clinic["shadow_mode"],
                            )
        except asyncio.CancelledError:
            break
        except Exception as exc:
            logger.exception("Debounce worker error: %s", exc)

        await asyncio.sleep(1)
