import logging
from typing import Any

import httpx

from app.core.config import settings

logger = logging.getLogger(__name__)

GRAPH_API_BASE = "https://graph.facebook.com/v21.0"


async def send_whatsapp_text(
    waba_phone_id: str,
    to_phone: str,
    body: str,
    shadow_mode: bool = True,
) -> dict[str, Any]:
    """
    Sends a free-form WhatsApp text reply inside the 24h customer service window.
    In shadow_mode, logs the message instead of dispatching to real patients.
    """
    if shadow_mode or not settings.waba_access_token:
        logger.info("[SHADOW/DRY-RUN WABA -> %s]: %s", to_phone, body)
        return {"ok": True, "shadow": True}

    url = f"{GRAPH_API_BASE}/{waba_phone_id}/messages"
    headers = {"Authorization": f"Bearer {settings.waba_access_token}"}
    payload = {
        "messaging_product": "whatsapp",
        "to": to_phone.lstrip("+"),
        "type": "text",
        "text": {"body": body[:4096]},
    }
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.post(url, headers=headers, json=payload)
        if resp.status_code >= 400:
            logger.error("WABA send failed (%s): %s", resp.status_code, resp.text)
            return {"ok": False, "status_code": resp.status_code, "error": resp.text}
        return {"ok": True, "data": resp.json()}


async def send_whatsapp_template(
    waba_phone_id: str,
    to_phone: str,
    template_name: str,
    language: str = "en",
    body_params: list[str] | None = None,
    shadow_mode: bool = True,
) -> dict[str, Any]:
    """Sends a pre-approved Meta WABA Utility/Marketing template outside the 24h window."""
    if shadow_mode or not settings.waba_access_token:
        logger.info("[SHADOW/DRY-RUN TEMPLATE %s -> %s]: %s", template_name, to_phone, body_params)
        return {"ok": True, "shadow": True}

    url = f"{GRAPH_API_BASE}/{waba_phone_id}/messages"
    headers = {"Authorization": f"Bearer {settings.waba_access_token}"}
    components = []
    if body_params:
        components.append({
            "type": "body",
            "parameters": [{"type": "text", "text": p} for p in body_params],
        })

    payload = {
        "messaging_product": "whatsapp",
        "to": to_phone.lstrip("+"),
        "type": "template",
        "template": {
            "name": template_name,
            "language": {"code": language},
            "components": components,
        },
    }
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.post(url, headers=headers, json=payload)
        if resp.status_code >= 400:
            logger.error("WABA template failed (%s): %s", resp.status_code, resp.text)
            return {"ok": False, "status_code": resp.status_code, "error": resp.text}
        return {"ok": True, "data": resp.json()}
