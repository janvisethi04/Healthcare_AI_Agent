"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "http://127.0.0.1:8000";
const DEFAULT_CLINIC_ID = "11111111-1111-1111-1111-111111111111";

type Clinic = { id: string; name: string; specialty_pack: string };
type ToolStep = { tool: string; ok: boolean };
type ChatMsg = { role: "user" | "agent"; text: string; redFlag?: string; tools?: ToolStep[] };

export default function PureVoiceAgentPage() {
  const [clinics, setClinics] = useState<Clinic[]>([]);
  const [clinicId, setClinicId] = useState<string>(DEFAULT_CLINIC_ID);
  const [phone, setPhone] = useState("+919999999999");
  const [inputMsg, setInputMsg] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [sending, setSending] = useState(false);

  // Gemini Live Speech-to-Speech state
  const [liveCallActive, setLiveCallActive] = useState(false);
  const [liveStatus, setLiveStatus] = useState("Tap the orb to talk to the Clinic AI Voice Agent");
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const playNextTimeRef = useRef<number>(0);

  useEffect(() => {
    fetch(`${API_BASE}/api/clinics`)
      .then((r) => r.json())
      .then((res) => {
        if (res.clinics?.length) setClinics(res.clinics);
      })
      .catch(() => {});
  }, []);

  const playPcm24k = (arrayBuffer: ArrayBuffer) => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const int16 = new Int16Array(arrayBuffer);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;

    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime, playNextTimeRef.current);
    src.start(startAt);
    playNextTimeRef.current = startAt + buffer.duration;
  };

  const stopLiveCall = () => {
    wsRef.current?.close();
    wsRef.current = null;
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    audioCtxRef.current?.close();
    audioCtxRef.current = null;
    setLiveCallActive(false);
    setLiveStatus("Tap the orb to talk to the Clinic AI Voice Agent");
  };

  const toggleLiveCall = async () => {
    if (liveCallActive) {
      stopLiveCall();
      return;
    }
    try {
      setLiveStatus("Connecting Gemini Live Speech-to-Speech...");
      const wsBase = API_BASE.replace(/^http/, "ws");
      const ws = new WebSocket(`${wsBase}/ws/voice/live?clinic_id=${clinicId}&phone=${encodeURIComponent(phone)}&role=patient`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      const ctx = new AudioContext({ sampleRate: 16000 });
      audioCtxRef.current = ctx;
      playNextTimeRef.current = ctx.currentTime;

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);

      processor.onaudioprocess = (e) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const input = e.inputBuffer.getChannelData(0);
        const pcm16 = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        ws.send(pcm16.buffer);
      };

      source.connect(processor);
      processor.connect(ctx.destination);

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          playPcm24k(ev.data);
          return;
        }
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "ready") {
            setLiveCallActive(true);
            setLiveStatus("Listening & Speaking Live (Gemini 2.5 Native Audio)");
          } else if (msg.type === "interrupted") {
            playNextTimeRef.current = ctx.currentTime;
          } else if (msg.type === "error") {
            setLiveStatus(`Error: ${msg.message}`);
          }
        } catch {}
      };
      ws.onclose = () => stopLiveCall();
    } catch {
      setLiveStatus("Microphone permission ya HTTPS connection check karein");
      stopLiveCall();
    }
  };

  const sendToAgent = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed || sending) return;
    setMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    setInputMsg("");
    setSending(true);
    try {
      const res = await fetch(`${API_BASE}/api/test-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clinic_id: clinicId, phone_e164: phone, message: trimmed, role: "patient" }),
      });
      const data = await res.json();
      const reply = data.reply || (data.ai_paused ? "[Escalated to clinic staff]" : "No reply");
      setMessages((prev) => [...prev, { role: "agent", text: reply, redFlag: data.red_flag, tools: data.tool_trace }]);
    } catch {
      setMessages((prev) => [...prev, { role: "agent", text: "Agent se connect nahi ho pa raha." }]);
    } finally {
      setSending(false);
    }
  };

  const currentClinic = clinics.find((c) => c.id === clinicId);

  return (
    <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "20px 28px", maxWidth: 960, margin: "0 auto" }}>
      {/* Minimal Floating Top Bar */}
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ width: 9, height: 9, borderRadius: 999, background: "#10b981", boxShadow: "0 0 12px #10b981" }} />
          <span style={{ fontWeight: 700, fontSize: 15, letterSpacing: "-0.02em" }}>
            {currentClinic ? currentClinic.name : "ConverseAI Clinic Agent"}
          </span>
          <select
            value={clinicId}
            onChange={(e) => setClinicId(e.target.value)}
            style={{
              padding: "5px 10px",
              borderRadius: 999,
              background: "rgba(15,23,42,0.8)",
              color: "#94a3b8",
              border: "1px solid rgba(148,163,184,0.2)",
              fontSize: 12,
            }}
          >
            {clinics.length === 0 ? (
              <option value={DEFAULT_CLINIC_ID}>Arogya Care (dental)</option>
            ) : (
              clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.specialty_pack})
                </option>
              ))
            )}
          </select>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            title="Your Phone Number"
            style={{
              width: 126,
              padding: "6px 10px",
              borderRadius: 999,
              background: "rgba(15,23,42,0.8)",
              color: "#cbd5e1",
              border: "1px solid rgba(148,163,184,0.2)",
              fontSize: 12,
              textAlign: "center",
            }}
          />
          <Link
            href="/dashboard"
            style={{
              padding: "7px 14px",
              borderRadius: 999,
              background: "rgba(56,189,248,0.12)",
              color: "#38bdf8",
              border: "1px solid rgba(56,189,248,0.3)",
              fontSize: 12,
              fontWeight: 600,
              textDecoration: "none",
            }}
          >
            Clinic Dashboard →
          </Link>
        </div>
      </header>

      {/* Centerpiece: Pure Voice AI Agent */}
      <section style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "24px 0" }}>
        {/* Big Interactive Voice Orb */}
        <button
          type="button"
          onClick={toggleLiveCall}
          aria-label={liveCallActive ? "End Live Voice Call" : "Start Gemini Live Voice Call"}
          style={{
            position: "relative",
            width: 164,
            height: 164,
            borderRadius: 999,
            border: "none",
            background: "transparent",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            marginBottom: 22,
          }}
        >
          {liveCallActive && (
            <span
              className="orb-ring"
              style={{
                position: "absolute",
                inset: -12,
                borderRadius: 999,
                border: "2px solid rgba(52, 211, 153, 0.7)",
              }}
            />
          )}
          <div
            className={liveCallActive ? "orb-live" : ""}
            style={{
              width: 148,
              height: 148,
              borderRadius: 999,
              background: liveCallActive
                ? "radial-gradient(circle at 32% 30%, #6ee7b7, #059669 65%, #022c22)"
                : "radial-gradient(circle at 32% 30%, #7dd3fc, #0284c7 65%, #082f49)",
              boxShadow: liveCallActive
                ? "0 0 60px rgba(16, 185, 129, 0.55)"
                : "0 0 45px rgba(14, 165, 233, 0.35)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              color: "#fff",
              fontWeight: 700,
              fontSize: 15,
              transition: "all 0.25s ease",
            }}
          >
            <span>{liveCallActive ? "END CALL" : "TAP TO SPEAK"}</span>
            <span style={{ fontSize: 11, opacity: 0.85, marginTop: 4, fontWeight: 500 }}>
              {liveCallActive ? "Live Audio" : "Gemini Live"}
            </span>
          </div>
        </button>

        <div style={{ fontSize: 14, color: liveCallActive ? "#34d399" : "#94a3b8", fontWeight: 500, marginBottom: 20, textAlign: "center" }}>
          {liveStatus}
        </div>

        {/* Clean Conversational Thread (Only appears when chatting) */}
        {messages.length > 0 && (
          <div
            style={{
              width: "100%",
              maxWidth: 680,
              maxHeight: 280,
              overflowY: "auto",
              padding: "12px 14px",
              borderRadius: 16,
              background: "rgba(15, 23, 42, 0.55)",
              border: "1px solid rgba(148, 163, 184, 0.12)",
              marginBottom: 16,
            }}
          >
            {messages.map((m, i) => (
              <div key={i} style={{ marginBottom: 12, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
                {m.tools && m.tools.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 5 }}>
                    {m.tools.map((t, idx) => (
                      <span
                        key={idx}
                        style={{
                          fontSize: 10,
                          padding: "2px 8px",
                          borderRadius: 999,
                          background: "rgba(16,185,129,0.14)",
                          color: "#34d399",
                          border: "1px solid rgba(16,185,129,0.3)",
                        }}
                      >
                        ✓ {t.tool}
                      </span>
                    ))}
                  </div>
                )}
                <div
                  style={{
                    maxWidth: "85%",
                    padding: "10px 14px",
                    borderRadius: 14,
                    fontSize: 14,
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                    background: m.redFlag ? "#7f1d1d" : m.role === "user" ? "#0284c7" : "#1e293b",
                    color: "#f8fafc",
                  }}
                >
                  {m.text}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Quick Voice/Chat Suggestions */}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center", maxWidth: 680 }}>
          {[
            "Dr. Sharma ki fees aur treatments kya hain?",
            "Kal subah ka slot book karna hai",
            "Mujhe chest pain ho raha hai",
          ].map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => sendToAgent(prompt)}
              style={{
                padding: "7px 13px",
                borderRadius: 999,
                background: "rgba(15, 23, 42, 0.75)",
                border: "1px solid rgba(148, 163, 184, 0.18)",
                color: "#cbd5e1",
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              {prompt}
            </button>
          ))}
        </div>
      </section>

      {/* Minimal Bottom Chat Bar */}
      <footer style={{ width: "100%", maxWidth: 680, margin: "0 auto" }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendToAgent(inputMsg);
          }}
          style={{
            display: "flex",
            gap: 8,
            padding: 6,
            borderRadius: 16,
            background: "rgba(15, 23, 42, 0.8)",
            border: "1px solid rgba(148, 163, 184, 0.18)",
          }}
        >
          <input
            placeholder="Ya yahan likh kar AI Agent se baat karein..."
            value={inputMsg}
            onChange={(e) => setInputMsg(e.target.value)}
            style={{
              flex: 1,
              padding: "10px 14px",
              background: "transparent",
              border: "none",
              outline: "none",
              color: "#fff",
              fontSize: 14,
            }}
          />
          <button
            type="submit"
            disabled={sending}
            style={{
              padding: "10px 20px",
              borderRadius: 12,
              border: "none",
              background: "linear-gradient(135deg, #38bdf8, #0ea5e9)",
              color: "#082f49",
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            {sending ? "..." : "Send"}
          </button>
        </form>
      </footer>
    </div>
  );
}
