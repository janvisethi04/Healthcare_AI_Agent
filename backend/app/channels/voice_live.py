import asyncio
import logging
import uuid
from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from google import genai
from google.genai import types

from app.agent.orchestrator import STAFF_PROMPT_ADDON, SYSTEM_PROMPT, _build_tool_declarations, _dispatch_tool
from app.agent.tools import SessionContext
from app.core.config import settings
from app.core.db import get_system_conn, get_tenant_conn

logger = logging.getLogger(__name__)
router = APIRouter(tags=["voice-live"])

LIVE_MODEL = "gemini-2.5-flash-native-audio-preview-12-2025"


@router.websocket("/ws/voice/live")
async def voice_live_ws(
    ws: WebSocket,
    clinic_id: UUID = Query(default=UUID("11111111-1111-1111-1111-111111111111")),
    phone: str = Query(default="+919999999999"),
    role: str = Query(default="patient"),
):
    """
    Native Speech-to-Speech Voice Agent using Gemini Live API (v1alpha).
    - Receives 16kHz Int16 PCM audio from browser/client WebSocket
    - Streams 24kHz Int16 PCM audio back from Gemini Live
    - Executes Supabase clinic tools live mid-call
    """
    await ws.accept()

    if not settings.gemini_api_key:
        await ws.send_json({"type": "error", "message": "GEMINI_API_KEY not configured"})
        await ws.close()
        return

    async with get_system_conn() as conn:
        clinic = await conn.fetchrow(
            "SELECT id, name, specialty_pack, timezone FROM clinics WHERE id = $1",
            clinic_id,
        )
    if not clinic:
        await ws.send_json({"type": "error", "message": "Clinic not found"})
        await ws.close()
        return

    async with get_tenant_conn(clinic_id) as conn:
        family_id = await conn.fetchval(
            """
            INSERT INTO family_accounts (clinic_id, phone_e164)
            VALUES ($1, $2)
            ON CONFLICT (clinic_id, phone_e164) DO UPDATE SET phone_e164 = EXCLUDED.phone_e164
            RETURNING id
            """,
            clinic_id, phone,
        )

    ctx = SessionContext(clinic_id=clinic_id, family_account_id=family_id, turn_id=str(uuid.uuid4()))
    sys_prompt = SYSTEM_PROMPT.format(
        clinic_name=clinic["name"],
        specialty_pack=clinic["specialty_pack"],
        timezone=clinic["timezone"],
        now_local=datetime.now().isoformat(timespec="minutes"),
    ) + "\n7. VOICE MODE: Speak concisely in natural Hindi/Hinglish/English. Keep responses short for phone/voice."
    if role == "staff":
        sys_prompt += STAFF_PROMPT_ADDON

    client = genai.Client(api_key=settings.gemini_api_key, http_options={"api_version": "v1alpha"})
    config = types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        system_instruction=types.Content(parts=[types.Part.from_text(text=sys_prompt)]),
        tools=[types.Tool(function_declarations=_build_tool_declarations(role=role))],
    )

    try:
        async with client.aio.live.connect(model=LIVE_MODEL, config=config) as session:
            await ws.send_json({"type": "ready", "model": LIVE_MODEL})

            async def client_to_gemini():
                try:
                    while True:
                        msg = await ws.receive()
                        if msg.get("bytes"):
                            await session.send_realtime_input(
                                audio=types.Blob(data=msg["bytes"], mime_type="audio/pcm;rate=16000")
                            )
                        elif msg.get("text"):
                            await session.send_realtime_input(text=msg["text"])
                except WebSocketDisconnect:
                    pass

            async def gemini_to_client():
                async for response in session.receive():
                    if response.data:
                        await ws.send_bytes(response.data)

                    server_content = getattr(response, "server_content", None)
                    if server_content and getattr(server_content, "interrupted", False):
                        await ws.send_json({"type": "interrupted"})

                    tool_call = getattr(response, "tool_call", None)
                    if tool_call and tool_call.function_calls:
                        fn_responses: list[types.FunctionResponse] = []
                        for fc in tool_call.function_calls:
                            result = await _dispatch_tool(ctx, fc.name, dict(fc.args or {}), role=role)
                            fn_responses.append(
                                types.FunctionResponse(id=fc.id, name=fc.name, response=result)
                            )
                        await session.send_tool_response(function_responses=fn_responses)

            t1 = asyncio.create_task(client_to_gemini())
            t2 = asyncio.create_task(gemini_to_client())
            done, pending = await asyncio.wait([t1, t2], return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.exception("Gemini Live WebSocket error: %s", exc)
        try:
            await ws.send_json({"type": "error", "message": str(exc)})
        except Exception:
            pass
