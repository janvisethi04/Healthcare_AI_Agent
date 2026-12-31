import asyncio
import json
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
    Low-latency Speech-to-Speech Voice Agent using Gemini Live API (v1alpha).
    - Streams 16kHz Int16 PCM audio in, 24kHz Int16 PCM audio out
    - Emits live transcriptions + `tool_executed` events so the Dashboard updates live
    - Persists voice transcripts to `chat_messages`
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
    ) + "\n7. VOICE MODE: Reply immediately in crisp, short Hindi/Hinglish/English sentences (1-2 sentences max)."
    if role == "staff":
        sys_prompt += STAFF_PROMPT_ADDON

    client = genai.Client(api_key=settings.gemini_api_key, http_options={"api_version": "v1alpha"})
    config = types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        system_instruction=types.Content(parts=[types.Part.from_text(text=sys_prompt)]),
        tools=[types.Tool(function_declarations=_build_tool_declarations(role=role))],
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
    )

    async def save_voice_msg(msg_role: str, text: str, trace: list[dict] | None = None):
        if not text.strip():
            return
        async with get_tenant_conn(clinic_id) as conn:
            await conn.execute(
                """
                INSERT INTO chat_messages (clinic_id, family_account_id, role, content, tool_trace_json)
                VALUES ($1, $2, $3, $4, $5::jsonb)
                """,
                clinic_id, family_id, msg_role, text.strip(), json.dumps(trace or []),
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
                user_buf: list[str] = []
                agent_buf: list[str] = []
                turn_tools: list[dict] = []

                async for response in session.receive():
                    if response.data:
                        await ws.send_bytes(response.data)

                    sc = getattr(response, "server_content", None)
                    if sc:
                        if getattr(sc, "interrupted", False):
                            await ws.send_json({"type": "interrupted"})
                        in_tr = getattr(sc, "input_transcription", None)
                        if in_tr and getattr(in_tr, "text", None):
                            user_buf.append(in_tr.text)
                        out_tr = getattr(sc, "output_transcription", None)
                        if out_tr and getattr(out_tr, "text", None):
                            agent_buf.append(out_tr.text)
                        if getattr(sc, "turn_complete", False):
                            u_text = "".join(user_buf).strip()
                            a_text = "".join(agent_buf).strip()
                            if u_text:
                                await ws.send_json({"type": "transcript", "role": "user", "text": u_text})
                                await save_voice_msg("user", u_text)
                            if a_text:
                                await ws.send_json({"type": "transcript", "role": "agent", "text": a_text, "tools": turn_tools})
                                await save_voice_msg("agent", a_text, turn_tools)
                            user_buf.clear()
                            agent_buf.clear()
                            turn_tools = []

                    tool_call = getattr(response, "tool_call", None)
                    if tool_call and tool_call.function_calls:
                        fn_responses: list[types.FunctionResponse] = []
                        for fc in tool_call.function_calls:
                            result = await _dispatch_tool(ctx, fc.name, dict(fc.args or {}), role=role)
                            step = {"tool": fc.name, "ok": bool(result.get("ok"))}
                            turn_tools.append(step)
                            await ws.send_json({"type": "tool_executed", **step})
                            fn_responses.append(
                                types.FunctionResponse(id=fc.id, name=fc.name, response=result)
                            )
                        await session.send_tool_response(function_responses=fn_responses)

            t1 = asyncio.create_task(client_to_gemini())
            t2 = asyncio.create_task(gemini_to_client())
            _, pending = await asyncio.wait([t1, t2], return_when=asyncio.FIRST_COMPLETED)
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
