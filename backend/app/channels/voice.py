from uuid import UUID

from fastapi import APIRouter
from pydantic import BaseModel

from app.agent.orchestrator import handle_turn

router = APIRouter(prefix="/webhooks/voice", tags=["voice"])


class VoiceTurnRequest(BaseModel):
    clinic_id: UUID = UUID("11111111-1111-1111-1111-111111111111")
    caller_phone: str
    transcript: str
    call_id: str | None = None


@router.post("/turn")
async def handle_voice_turn(req: VoiceTurnRequest):
    """
    Universal Voice AI webhook (compatible with Bolna, Vapi, Retell, or Twilio Media/Gather).
    Runs the same Red-Flag Gate + Gemini + Supabase tools and returns concise spoken text.
    """
    result = await handle_turn(req.clinic_id, req.caller_phone, req.transcript)
    reply = result.get("reply") or "Kripya thodi der mein call karein, main aapko staff se connect kar rahi hoon."
    return {
        "speak": reply,
        "end_call": bool(result.get("red_flag") or result.get("ai_paused")),
        "red_flag": result.get("red_flag"),
    }
