import hashlib
import hmac
import json

from fastapi import APIRouter, HTTPException, Query, Request, Response

from app.core.config import settings
from app.core.db import get_system_conn

router = APIRouter(prefix="/webhooks/whatsapp", tags=["whatsapp"])


def verify_meta_signature(raw_body: bytes, signature_header: str | None) -> bool:
    if not signature_header or not signature_header.startswith("sha256="):
        return False
    expected = hmac.new(
        settings.waba_app_secret.encode("utf-8"),
        raw_body,
        hashlib.sha256,
    ).hexdigest()
    received = signature_header.split("=", 1)[1]
    return hmac.compare_digest(expected, received)


@router.get("")
async def verify_webhook(
    hub_mode: str = Query(alias="hub.mode"),
    hub_verify_token: str = Query(alias="hub.verify_token"),
    hub_challenge: str = Query(alias="hub.challenge"),
):
    if hub_mode == "subscribe" and hub_verify_token == settings.waba_verify_token:
        return Response(content=hub_challenge, media_type="text/plain")
    raise HTTPException(status_code=403, detail="Invalid verify token")


@router.post("")
async def receive_whatsapp_event(request: Request):
    """
    Fast ACK webhook (Supabase-only): verifies X-Hub-Signature-256,
    dedupes msg_id in `webhook_events`, buffers into `inbound_buffer`,
    and immediately returns 200 OK.
    """
    raw_body = await request.body()
    sig = request.headers.get("X-Hub-Signature-256")
    if settings.app_env != "development" and not verify_meta_signature(raw_body, sig):
        raise HTTPException(status_code=401, detail="Invalid signature")

    payload = json.loads(raw_body.decode("utf-8"))

    async with get_system_conn() as conn:
        for entry in payload.get("entry", []):
            for change in entry.get("changes", []):
                value = change.get("value", {})
                phone_number_id = value.get("metadata", {}).get("phone_number_id")
                for msg in value.get("messages", []):
                    sender = msg.get("from")
                    msg_id = msg.get("id")
                    if not (phone_number_id and sender and msg_id):
                        continue

                    inserted = await conn.fetchval(
                        """
                        INSERT INTO webhook_events (msg_id)
                        VALUES ($1)
                        ON CONFLICT (msg_id) DO NOTHING
                        RETURNING msg_id
                        """,
                        msg_id,
                    )
                    if not inserted:
                        continue

                    await conn.execute(
                        """
                        INSERT INTO inbound_buffer (waba_phone_id, sender_phone, payload_json)
                        VALUES ($1, $2, $3::jsonb)
                        """,
                        phone_number_id,
                        sender,
                        json.dumps(msg),
                    )

    return {"status": "accepted"}
