"use client";

import { useEffect, useRef, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "http://127.0.0.1:8000";
const DEFAULT_CLINIC_ID = "11111111-1111-1111-1111-111111111111";

type Clinic = { id: string; name: string; specialty_pack: string; shadow_mode: boolean };
type ToolStep = { tool: string; ok: boolean };
type ChatMsg = { role: "user" | "agent"; text: string; redFlag?: string; tools?: ToolStep[] };
type AutoEvent = { id: string; event_type: string; actor_type: string; created_at: string };

const AUTOMATION_PIPELINES = [
  { name: "Gemini Live Voice", desc: "Real-time 16kHz/24kHz speech-to-speech + mid-call booking", status: "LIVE" },
  { name: "3s WhatsApp Debounce", desc: "Batches rapid messages into one clean AI turn", status: "ACTIVE" },
  { name: "24h & 2h Reminders", desc: "Auto-dispatches WABA utility reminders", status: "ACTIVE" },
  { name: "No-Show Recovery", desc: "Auto-detects missed slots (20m) & sends rebooking", status: "ACTIVE" },
  { name: "108 Red-Flag Gate", desc: "Pre-LLM emergency escalation & staff alert", status: "ARMED" },
];

export default function AutonomousClinicAgentPage() {
  const [clinics, setClinics] = useState<Clinic[]>([]);
  const [clinicId, setClinicId] = useState<string>(DEFAULT_CLINIC_ID);
  const [events, setEvents] = useState<AutoEvent[]>([]);
  const [phone, setPhone] = useState("+919999999999");
  const [inputMsg, setInputMsg] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      role: "agent",
      text: "Namaste! Main aapka Autonomous Clinic AI & Voice Agent hoon. Aap live voice call par baat kar sakte hain ya chat mein doctor, treatment, fees, aur slot booking test kar sakte hain.",
    },
  ]);
  const [sending, setSending] = useState(false);

  // Add Clinic Modal
  const [showAddClinic, setShowAddClinic] = useState(false);
  const [newClinicName, setNewClinicName] = useState("");
  const [newSpecialty, setNewSpecialty] = useState("dermatology");
  const [newDocName, setNewDocName] = useState("Dr. Kapoor");

  // Gemini Live Voice Call state
  const [liveCallActive, setLiveCallActive] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string>("Ready for Speech-to-Speech");
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const playNextTimeRef = useRef<number>(0);

  const loadClinics = async () => {
    try {
      const res = await fetch(`${API_BASE}/api/clinics`).then((r) => r.json());
      if (res.clinics?.length) setClinics(res.clinics);
    } catch {}
  };

  const refreshEvents = async () => {
    try {
      const auto = await fetch(`${API_BASE}/api/clinics/${clinicId}/automations`).then((r) => r.json());
      setEvents(auto.events || []);
    } catch {}
  };

  useEffect(() => {
    loadClinics();
  }, []);

  useEffect(() => {
    refreshEvents();
    const id = setInterval(refreshEvents, 4000);
    return () => clearInterval(id);
  }, [clinicId]);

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
    setLiveStatus("Ready for Speech-to-Speech");
  };

  const toggleLiveCall = async () => {
    if (liveCallActive) {
      stopLiveCall();
      return;
    }
    try {
      setLiveStatus("Connecting Gemini Live...");
      const wsBase = API_BASE.replace(/^http/, "ws");
      const ws = new WebSocket(`${wsBase}/ws/voice/live?clinic_id=${clinicId}&phone=${encodeURIComponent(phone)}`);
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
            setLiveStatus("Speaking Live with Gemini 2.5");
          } else if (msg.type === "interrupted") {
            playNextTimeRef.current = ctx.currentTime;
          } else if (msg.type === "error") {
            setLiveStatus(`Error: ${msg.message}`);
          }
        } catch {}
      };
      ws.onclose = () => stopLiveCall();
    } catch {
      setLiveStatus("Mic permission ya HTTPS/WSS connection check karein");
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
        body: JSON.stringify({ clinic_id: clinicId, phone_e164: phone, message: trimmed }),
      });
      const data = await res.json();
      const reply = data.reply || (data.ai_paused ? "[AI paused — escalated to clinic staff]" : "No reply");
      setMessages((prev) => [...prev, { role: "agent", text: reply, redFlag: data.red_flag, tools: data.tool_trace }]);
      await refreshEvents();
    } catch {
      setMessages((prev) => [...prev, { role: "agent", text: "Backend API se connect nahi ho pa raha." }]);
    } finally {
      setSending(false);
    }
  };

  const handleAddClinic = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newClinicName.trim()) return;
    const res = await fetch(`${API_BASE}/api/clinics`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: newClinicName,
        specialty_pack: newSpecialty,
        doctor_name: newDocName,
        doctor_specialty: newSpecialty,
      }),
    }).then((r) => r.json());
    await loadClinics();
    if (res.id) setClinicId(res.id);
    setNewClinicName("");
    setShowAddClinic(false);
  };

  const currentClinic = clinics.find((c) => c.id === clinicId);

  return (
    <main style={{ maxWidth: 1180, margin: "0 auto", padding: "24px 20px" }}>
      {/* Top Bar */}
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 22, flexWrap: "wrap", gap: 12 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ width: 10, height: 10, borderRadius: 999, background: "#10b981", boxShadow: "0 0 12px #10b981" }} />
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700, letterSpacing: "-0.02em" }}>
              ConverseAI · Autonomous Healthcare Agent
            </h1>
          </div>
          <p style={{ margin: "4px 0 0 20px", color: "#94a3b8", fontSize: 13 }}>
            Gemini Live Speech-to-Speech · Multi-Clinic Brain · Zero-Manual Automation
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <select
            value={clinicId}
            onChange={(e) => setClinicId(e.target.value)}
            style={{
              padding: "8px 12px",
              borderRadius: 10,
              background: "#111827",
              color: "#f8fafc",
              border: "1px solid #1e293b",
              fontSize: 13,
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
          <button
            onClick={() => setShowAddClinic(!showAddClinic)}
            style={{
              padding: "8px 14px",
              borderRadius: 10,
              background: "#1e293b",
              color: "#38bdf8",
              border: "1px solid #334155",
              cursor: "pointer",
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            + Add Clinic
          </button>
        </div>
      </header>

      {showAddClinic && (
        <form
          onSubmit={handleAddClinic}
          style={{
            background: "#111827",
            border: "1px solid #1e293b",
            borderRadius: 14,
            padding: 16,
            marginBottom: 20,
            display: "flex",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <input
            placeholder="Clinic Name (e.g. Glow Skin Clinic)"
            value={newClinicName}
            onChange={(e) => setNewClinicName(e.target.value)}
            style={{ flex: 1, minWidth: 200, padding: 9, borderRadius: 8, background: "#070b14", color: "#fff", border: "1px solid #334155" }}
          />
          <select
            value={newSpecialty}
            onChange={(e) => setNewSpecialty(e.target.value)}
            style={{ padding: 9, borderRadius: 8, background: "#070b14", color: "#fff", border: "1px solid #334155" }}
          >
            <option value="dental">Dental</option>
            <option value="dermatology">Dermatology</option>
            <option value="diagnostics">Diagnostics</option>
            <option value="general_opd">General OPD</option>
            <option value="pediatrics">Pediatrics</option>
          </select>
          <input
            placeholder="Primary Doctor Name"
            value={newDocName}
            onChange={(e) => setNewDocName(e.target.value)}
            style={{ padding: 9, borderRadius: 8, background: "#070b14", color: "#fff", border: "1px solid #334155" }}
          />
          <button
            type="submit"
            style={{ padding: "9px 18px", borderRadius: 8, border: "none", background: "#10b981", color: "#022c22", fontWeight: 700, cursor: "pointer" }}
          >
            Deploy Clinic Brain
          </button>
        </form>
      )}

      {/* Main 2-Column Agent + Automation Layout */}
      <div style={{ display: "grid", gridTemplateColumns: "1.8fr 1fr", gap: 20 }}>
        {/* Left: Live Voice Orb + Autonomous Agent Stream */}
        <section
          style={{
            background: "#0f172a",
            border: "1px solid #1e293b",
            borderRadius: 16,
            padding: 18,
            display: "flex",
            flexDirection: "column",
            height: 600,
          }}
        >
          {/* Voice Agent Header */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "12px 14px",
              background: "#070b14",
              borderRadius: 12,
              border: "1px solid #1e293b",
              marginBottom: 14,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 999,
                  background: liveCallActive
                    ? "radial-gradient(circle, #34d399, #059669)"
                    : "radial-gradient(circle, #38bdf8, #0284c7)",
                  boxShadow: liveCallActive ? "0 0 22px #10b981" : "0 0 12px rgba(56,189,248,0.4)",
                }}
              />
              <div>
                <div style={{ fontSize: 14, fontWeight: 600 }}>
                  {currentClinic ? currentClinic.name : "Clinic Voice Agent"}
                </div>
                <div style={{ fontSize: 12, color: liveCallActive ? "#34d399" : "#94a3b8" }}>{liveStatus}</div>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                title="Patient Phone"
                style={{ width: 125, padding: "6px 10px", borderRadius: 8, background: "#111827", color: "#e2e8f0", border: "1px solid #334155", fontSize: 12 }}
              />
              <button
                type="button"
                onClick={toggleLiveCall}
                style={{
                  padding: "8px 16px",
                  borderRadius: 10,
                  border: "none",
                  background: liveCallActive ? "#ef4444" : "#10b981",
                  color: liveCallActive ? "#fff" : "#022c22",
                  fontWeight: 700,
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                {liveCallActive ? "End Live Call" : "Start Gemini Live Call"}
              </button>
            </div>
          </div>

          {/* Conversation + Live Tool Execution Trace */}
          <div style={{ flex: 1, overflowY: "auto", padding: "6px 4px", marginBottom: 12 }}>
            {messages.map((m, i) => (
              <div key={i} style={{ marginBottom: 12, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
                {m.tools && m.tools.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                    {m.tools.map((t, idx) => (
                      <span
                        key={idx}
                        style={{
                          fontSize: 11,
                          padding: "2px 8px",
                          borderRadius: 999,
                          background: t.ok ? "rgba(16,185,129,0.15)" : "rgba(239,68,68,0.15)",
                          color: t.ok ? "#34d399" : "#f87171",
                          border: `1px solid ${t.ok ? "rgba(16,185,129,0.35)" : "rgba(239,68,68,0.35)"}`,
                        }}
                      >
                        {t.ok ? "✓" : "✕"} {t.tool}
                      </span>
                    ))}
                  </div>
                )}
                <div
                  style={{
                    maxWidth: "82%",
                    padding: "10px 14px",
                    borderRadius: 12,
                    fontSize: 14,
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                    background: m.redFlag ? "#450a0a" : m.role === "user" ? "#0284c7" : "#1e293b",
                    color: m.redFlag ? "#fecaca" : "#f8fafc",
                    border: m.redFlag ? "1px solid #ef4444" : "none",
                  }}
                >
                  {m.text}
                </div>
              </div>
            ))}
          </div>

          {/* Quick Triggers */}
          <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
            {[
              "Dr. Sharma kaunse treatments karti hain aur fees kya hai?",
              "Kal subah ka slot book karna hai",
              "Mujhe chest pain ho raha hai",
            ].map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => sendToAgent(sample)}
                style={{
                  fontSize: 12,
                  padding: "5px 10px",
                  borderRadius: 999,
                  border: "1px solid #334155",
                  background: "#111827",
                  color: "#cbd5e1",
                  cursor: "pointer",
                }}
              >
                {sample}
              </button>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              sendToAgent(inputMsg);
            }}
            style={{ display: "flex", gap: 8 }}
          >
            <input
              placeholder="Agent ko command dein ya patient message test karein..."
              value={inputMsg}
              onChange={(e) => setInputMsg(e.target.value)}
              style={{
                flex: 1,
                padding: 11,
                borderRadius: 10,
                background: "#070b14",
                color: "#fff",
                border: "1px solid #334155",
                fontSize: 14,
              }}
            />
            <button
              type="submit"
              disabled={sending}
              style={{
                padding: "11px 20px",
                borderRadius: 10,
                border: "none",
                background: "#38bdf8",
                color: "#082f49",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              {sending ? "Thinking..." : "Send"}
            </button>
          </form>
        </section>

        {/* Right: Autonomous Automation Engine */}
        <section
          style={{
            background: "#0f172a",
            border: "1px solid #1e293b",
            borderRadius: 16,
            padding: 18,
            display: "flex",
            flexDirection: "column",
            height: 600,
          }}
        >
          <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 700, color: "#f8fafc" }}>
            Autonomous Workflows (24/7)
          </h2>

          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 18 }}>
            {AUTOMATION_PIPELINES.map((p) => (
              <div
                key={p.name}
                style={{
                  padding: "9px 12px",
                  borderRadius: 10,
                  background: "#070b14",
                  border: "1px solid #1e293b",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{p.name}</div>
                  <div style={{ fontSize: 11, color: "#94a3b8" }}>{p.desc}</div>
                </div>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    padding: "3px 7px",
                    borderRadius: 999,
                    background: "rgba(16,185,129,0.15)",
                    color: "#34d399",
                    whiteSpace: "nowrap",
                  }}
                >
                  {p.status}
                </span>
              </div>
            ))}
          </div>

          <h3 style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 600, color: "#94a3b8" }}>
            Live Execution Feed
          </h3>
          <div style={{ flex: 1, overflowY: "auto", background: "#070b14", borderRadius: 10, padding: 10, border: "1px solid #1e293b" }}>
            {events.length === 0 ? (
              <p style={{ color: "#64748b", fontSize: 12, margin: 0 }}>
                Waiting for live events (bookings, red flags, no-show recovery)...
              </p>
            ) : (
              events.map((ev) => (
                <div key={ev.id} style={{ padding: "7px 0", borderBottom: "1px solid #1e293b", fontSize: 12 }}>
                  <div style={{ fontWeight: 600, color: "#38bdf8" }}>{ev.event_type}</div>
                  <div style={{ color: "#64748b", fontSize: 11 }}>
                    {ev.actor_type} · {new Date(ev.created_at).toLocaleTimeString()}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
