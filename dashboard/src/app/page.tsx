"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "http://127.0.0.1:8000";
const DEFAULT_CLINIC_ID = "11111111-1111-1111-1111-111111111111";

type Clinic = { id: string; name: string; specialty_pack: string };
type ToolStep = { tool: string; ok: boolean };
type ChatMsg = { role: "user" | "agent"; text: string; redFlag?: string; tools?: ToolStep[] };
type AutoEvent = { id: string; event_type: string; actor_type: string; created_at: string };
type QueueItem = { id: string; token_number: number; walkin_name: string | null; priority: string; status: string };
type ApptRecord = { id: string; slot_start: string; status: string; fee_amount: number; patient_name: string; doctor_name: string };

const BUILTIN_TOOLS = [
  { key: "get_doctors_and_treatments", title: "Doctor & Fee Discovery", sub: "Active", icon: "🩺" },
  { key: "lock_slot", title: "Atomic 3-Min Slot Hold", sub: "GiST Guard", icon: "⏱️" },
  { key: "check_followup_and_package", title: "Follow-Up & Package", sub: "₹0 Window", icon: "📅" },
  { key: "reschedule_or_cancel", title: "Rescheduling & Cancel", sub: "Lock-First", icon: "🔄" },
  { key: "list_family_patients", title: "Family & Minor Mapping", sub: "1-Phone", icon: "👨‍👩‍👧" },
  { key: "get_live_queue_status", title: "Live Queue & Wait", sub: "Real-Time", icon: "⏳" },
  { key: "search_clinic_faqs", title: "pgvector FAQ Search", sub: "RAG", icon: "🔍" },
  { key: "trigger_red_flag_escalation", title: "Red-Flag Emergency", sub: "108 Alert", icon: "🚨" },
  { key: "handoff_to_human", title: "Human Staff Handoff", sub: "ai_paused", icon: "🧑‍⚕️" },
  { key: "staff_manage_queue", title: "Walk-In Token Gen", sub: "Staff Voice", icon: "🎫" },
  { key: "staff_onboard_clinic_or_doctor", title: "Multi-Clinic RLS", sub: "PostgreSQL", icon: "🏥" },
];

const PIPELINE_TIMELINE = [
  { title: "WhatsApp Debounce", desc: "Batches rapid messages into single AI turn (3s Debounce)", time: "Active", color: "#10b981", icon: "💬" },
  { title: "Expired Lock Cleanup", desc: "Releases expired 3-min holds automatically (60s cron)", time: "Every 60s", color: "#0284c7", icon: "🔓" },
  { title: "24H & 2H Reminders", desc: "Sends WhatsApp reminders for confirmed visits", time: "Scheduled", color: "#f59e0b", icon: "🔔" },
  { title: "No-Show Recovery", desc: "Detects missed slots (20m) → Auto-sends rebook message", time: "Auto", color: "#ef4444", icon: "🔁" },
  { title: "Post-Visit Feedback", desc: "Sends automated rating request 2h post-visit", time: "Auto", color: "#eab308", icon: "⭐" },
  { title: "Multi-Tenant Security", desc: "PostgreSQL Row-Level Security: ENFORCED", time: "RLS Active", color: "#0d9488", icon: "🔒" },
];

export default function LightModeConverseAgent() {
  const [role, setRole] = useState<"patient" | "staff">("patient");
  const [clinics, setClinics] = useState<Clinic[]>([]);
  const [clinicId, setClinicId] = useState<string>(DEFAULT_CLINIC_ID);
  const [phone, setPhone] = useState("+919876543210");
  const [inputMsg, setInputMsg] = useState("");
  const [staffCmd, setStaffCmd] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      role: "user",
      text: "Mujhe Dr. Sharma ke paas kal subah 11 baje dental checkup chahiye...",
    },
    {
      role: "agent",
      text: "Checking Dr. Sharma's slots for tomorrow. 11:00 AM slot available hai — confirm karoon?",
      tools: [
        { tool: "get_doctors_and_treatments", ok: true },
        { tool: "check_slots", ok: true },
      ],
    },
  ]);
  const [sending, setSending] = useState(false);

  // Live DB state
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [appointments, setAppointments] = useState<ApptRecord[]>([]);
  const [events, setEvents] = useState<AutoEvent[]>([]);
  const [redFlagAlert, setRedFlagAlert] = useState<string | null>(null);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [holdSeconds, setHoldSeconds] = useState<number>(0);

  // Gemini Live Speech-to-Speech
  const [liveCallActive, setLiveCallActive] = useState(false);
  const [liveStatus, setLiveStatus] = useState("LIVE AUDIO CONVERSATION (BI-DIRECTIONAL PCM)");
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const playNextTimeRef = useRef<number>(0);

  const refreshData = async () => {
    try {
      const [cl, auto, rec] = await Promise.all([
        fetch(`${API_BASE}/api/clinics`).then((r) => r.json()),
        fetch(`${API_BASE}/api/clinics/${clinicId}/automations`).then((r) => r.json()),
        fetch(`${API_BASE}/api/clinics/${clinicId}/records`).then((r) => r.json()),
      ]);
      if (cl.clinics?.length) setClinics(cl.clinics);
      setEvents(auto.events || []);
      setQueue(auto.queue || []);
      setAppointments(rec.appointments || []);
    } catch {}
  };

  useEffect(() => {
    refreshData();
    const id = setInterval(refreshData, 3000);
    return () => clearInterval(id);
  }, [clinicId]);

  useEffect(() => {
    if (holdSeconds <= 0) return;
    const t = setInterval(() => setHoldSeconds((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [holdSeconds]);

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
    setLiveStatus("LIVE AUDIO CONVERSATION (BI-DIRECTIONAL PCM)");
  };

  const toggleLiveCall = async () => {
    if (liveCallActive) {
      stopLiveCall();
      return;
    }
    try {
      setLiveStatus("CONNECTING GEMINI 2.5 LIVE...");
      const wsBase = API_BASE.replace(/^http/, "ws");
      const ws = new WebSocket(`${wsBase}/ws/voice/live?clinic_id=${clinicId}&phone=${encodeURIComponent(phone)}&role=${role}`);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      const ctx = new AudioContext({ sampleRate: 16000 });
      audioCtxRef.current = ctx;
      playNextTimeRef.current = ctx.currentTime;

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(1024, 1, 1);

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
            setLiveStatus("SPEAKING LIVE · GEMINI 2.5 NATIVE AUDIO");
          } else if (msg.type === "interrupted") {
            playNextTimeRef.current = ctx.currentTime;
          } else if (msg.type === "transcript") {
            setMessages((prev) => [...prev, { role: msg.role, text: msg.text, tools: msg.tools }]);
            refreshData();
          } else if (msg.type === "tool_executed") {
            setActiveTool(msg.tool);
            if (msg.tool === "lock_slot") setHoldSeconds(180);
            refreshData();
          } else if (msg.type === "error") {
            setLiveStatus(`ERROR: ${msg.message}`);
          }
        } catch {}
      };
      ws.onclose = () => stopLiveCall();
    } catch {
      setLiveStatus("MIC PERMISSION OR HTTPS REQUIRED");
      stopLiveCall();
    }
  };

  const sendMessage = async (textToSend: string, overrideRole?: "patient" | "staff") => {
    const trimmed = textToSend.trim();
    if (!trimmed || sending) return;
    const useRole = overrideRole || role;
    setMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    if (!overrideRole) setInputMsg("");
    else setStaffCmd("");
    setSending(true);
    try {
      const res = await fetch(`${API_BASE}/api/test-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clinic_id: clinicId, phone_e164: phone, message: trimmed, role: useRole }),
      });
      const data = await res.json();
      if (data.red_flag) setRedFlagAlert(data.red_flag);
      if (data.tool_trace?.length) {
        const lastTool = data.tool_trace[data.tool_trace.length - 1].tool;
        setActiveTool(lastTool);
        if (data.tool_trace.some((t: ToolStep) => t.tool === "lock_slot")) setHoldSeconds(180);
      }
      const reply = data.reply || (data.ai_paused ? "[AI paused — escalated to staff]" : "No reply");
      setMessages((prev) => [...prev, { role: "agent", text: reply, redFlag: data.red_flag, tools: data.tool_trace }]);
      await refreshData();
    } catch {
      setMessages((prev) => [...prev, { role: "agent", text: "Backend se connect nahi ho pa raha." }]);
    } finally {
      setSending(false);
    }
  };

  const callingToken = queue.find((q) => q.status === "in_consultation") || queue[0];
  const waitingCount = queue.filter((q) => q.status === "waiting").length;
  const recentTools = messages.slice().reverse().find((m) => m.tools?.length)?.tools || [];
  const holdTimerStr = `${String(Math.floor(holdSeconds / 60)).padStart(2, "0")}:${String(holdSeconds % 60).padStart(2, "0")}`;

  return (
    <div style={{ maxWidth: 1440, margin: "0 auto", padding: "14px 18px" }}>
      {/* TOP COMMAND HEADER (Light Mode) */}
      <header
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: "10px 16px",
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRadius: 14,
          marginBottom: 14,
          boxShadow: "0 2px 10px rgba(15, 23, 42, 0.04)",
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 3, padding: "6px 8px", borderRadius: 10, background: "#f0fdfa", border: "1px solid #99f6e4" }}>
            {[10, 18, 13, 20, 11].map((h, i) => (
              <span key={i} style={{ width: 3, height: h, borderRadius: 99, background: i % 2 === 0 ? "#0d9488" : "#0284c7" }} />
            ))}
          </div>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontWeight: 800, fontSize: 17, color: "#0f172a", letterSpacing: "-0.02em" }}>ConverseAI</span>
              <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 6, background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" }}>
                AUTONOMOUS VOICE AGENT
              </span>
            </div>
            <div style={{ fontSize: 11, color: "#64748b" }}>clinic.theconverseai.com</div>
          </div>
        </div>

        {/* Clinic Selector */}
        <select
          value={clinicId}
          onChange={(e) => setClinicId(e.target.value)}
          style={{
            padding: "7px 12px",
            borderRadius: 10,
            background: "#f8fafc",
            color: "#0f172a",
            border: "1px solid #cbd5e1",
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          {clinics.length === 0 ? (
            <option value={DEFAULT_CLINIC_ID}>Arogya Care Multi-Specialty & Dental Clinic</option>
          ) : (
            clinics.map((c) => (
              <option key={c.id} value={c.id}>
                🏥 {c.name} ({c.specialty_pack})
              </option>
            ))
          )}
        </select>

        {/* Live Telemetry Pill */}
        <div style={{ fontSize: 11, color: "#475569" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, color: "#059669" }}>
            <span className="live-dot" style={{ width: 7, height: 7, borderRadius: 99, background: "#10b981" }} />
            LIVE AGENT ACTIVE
          </div>
          <div>Gemini 2.5 Live Audio (16kHz in / 24kHz out) · Queue: {queue.length} · Appts: {appointments.length}</div>
        </div>

        {/* Right Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            onClick={() => {
              if (liveCallActive) stopLiveCall();
              setRole(role === "staff" ? "patient" : "staff");
            }}
            style={{
              padding: "6px 12px",
              borderRadius: 10,
              border: role === "staff" ? "1px solid #059669" : "1px solid #cbd5e1",
              background: role === "staff" ? "#ecfdf5" : "#f8fafc",
              color: role === "staff" ? "#047857" : "#334155",
              fontSize: 11,
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            🎙️ Staff Voice Mode: {role === "staff" ? "ENABLED" : "OFF"}
          </button>

          <span style={{ padding: "6px 10px", borderRadius: 10, background: "#f8fafc", border: "1px solid #cbd5e1", fontSize: 11, fontWeight: 600, color: "#334155" }}>
            🛡️ RLS Secured
          </span>

          <Link
            href="/dashboard"
            style={{
              padding: "7px 12px",
              borderRadius: 10,
              background: "#0f172a",
              color: "#fff",
              fontSize: 11,
              fontWeight: 700,
              textDecoration: "none",
            }}
          >
            Full Records →
          </Link>
        </div>
      </header>

      {/* 3-COLUMN BODY (Matching Mockup 1:1 in Light Mode) */}
      <div style={{ display: "grid", gridTemplateColumns: "1.05fr 1.15fr 1fr", gap: 14, alignItems: "stretch" }}>
        {/* COLUMN 1: REAL-TIME SPEECH-TO-SPEECH AGENT */}
        <section
          style={{
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: 16,
            padding: 16,
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 4px 16px rgba(15, 23, 42, 0.04)",
          }}
        >
          <div style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: "#0f172a", letterSpacing: "0.02em" }}>
              REAL-TIME SPEECH-TO-SPEECH AGENT
            </div>
            <div style={{ fontSize: 11, color: "#0d9488", fontWeight: 600 }}>(Gemini Live Native Audio)</div>
          </div>

          {/* Animated Waveform Box */}
          <div
            onClick={toggleLiveCall}
            style={{
              cursor: "pointer",
              borderRadius: 14,
              padding: "18px 14px 12px",
              background: liveCallActive
                ? "linear-gradient(135deg, #ecfdf5, #e0f2fe)"
                : "linear-gradient(135deg, #f8fafc, #f0f9ff)",
              border: liveCallActive ? "1.5px solid #10b981" : "1px solid #cbd5e1",
              marginBottom: 10,
              textAlign: "center",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, height: 52, marginBottom: 8 }}>
              {[18, 32, 46, 28, 50, 38, 22, 48, 34, 24, 42, 26, 48, 30, 18].map((h, idx) => (
                <span
                  key={idx}
                  className={liveCallActive ? "wave-bar" : ""}
                  style={{
                    width: 4,
                    height: liveCallActive ? h : Math.max(8, h * 0.45),
                    borderRadius: 99,
                    background: liveCallActive
                      ? idx % 2 === 0 ? "#0d9488" : "#0284c7"
                      : "#94a3b8",
                    animationDelay: `${idx * 0.08}s`,
                  }}
                />
              ))}
            </div>
            <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: "0.05em", color: liveCallActive ? "#047857" : "#475569" }}>
              {liveStatus}
            </div>
          </div>

          {/* Caller Pill */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "8px 12px",
              borderRadius: 10,
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              marginBottom: 10,
              fontSize: 12,
            }}
          >
            <div>
              <div style={{ fontWeight: 700, color: "#0f172a" }}>📞 {role === "staff" ? "Staff Voice Line" : "Live Patient Call"}</div>
              <div style={{ fontSize: 11, color: "#64748b" }}>Speaking: Hinglish / English</div>
            </div>
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              style={{ width: 118, padding: "4px 8px", borderRadius: 7, border: "1px solid #cbd5e1", background: "#fff", fontSize: 11, color: "#0f172a" }}
            />
          </div>

          {/* Conversation Transcript */}
          <div className="smooth-scroll" style={{ flex: 1, minHeight: 170, maxHeight: 220, overflowY: "auto", padding: "6px 4px", marginBottom: 10 }}>
            {messages.map((m, i) => (
              <div
                key={i}
                style={{
                  marginBottom: 8,
                  padding: "9px 12px",
                  borderRadius: 10,
                  fontSize: 12.5,
                  lineHeight: 1.5,
                  wordBreak: "break-word",
                  background: m.redFlag ? "#fef2f2" : m.role === "user" ? "#f1f5f9" : "#f0fdfa",
                  border: m.redFlag ? "1px solid #fca5a5" : m.role === "user" ? "1px solid #e2e8f0" : "1px solid #99f6e4",
                  color: "#0f172a",
                }}
              >
                <strong style={{ color: m.role === "user" ? "#334155" : "#0d9488" }}>
                  {m.role === "user" ? "Patient: " : "ConverseAI: "}
                </strong>
                {m.text}
              </div>
            ))}
          </div>

          {/* Quick Chat Input */}
          <form onSubmit={(e) => { e.preventDefault(); sendMessage(inputMsg); }} style={{ display: "flex", gap: 6, marginBottom: 12 }}>
            <input
              value={inputMsg}
              onChange={(e) => setInputMsg(e.target.value)}
              placeholder="Type to test AI Agent..."
              style={{ flex: 1, padding: "8px 10px", borderRadius: 9, border: "1px solid #cbd5e1", fontSize: 12, background: "#f8fafc" }}
            />
            <button type="submit" disabled={sending} style={{ padding: "8px 14px", borderRadius: 9, border: "none", background: "#0284c7", color: "#fff", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>
              {sending ? "..." : "Send"}
            </button>
          </form>

          {/* Live Action Tracker (Mid-Call Execution) */}
          <div style={{ fontSize: 11, fontWeight: 700, color: "#475569", marginBottom: 6 }}>
            Live Action Tracker (Mid-Call Execution)
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
            <div style={{ padding: "7px 10px", borderRadius: 9, background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: 11, display: "flex", justifyContent: "space-between" }}>
              <span>✅ Doctor & Treatment Discovery</span>
              <span style={{ color: "#059669", fontWeight: 700 }}>Active</span>
            </div>
            <div style={{ padding: "7px 10px", borderRadius: 9, background: holdSeconds > 0 ? "#ecfdf5" : "#f8fafc", border: holdSeconds > 0 ? "1px solid #34d399" : "1px solid #e2e8f0", fontSize: 11, display: "flex", justifyContent: "space-between" }}>
              <span>⏱️ ATOMIC 3-MIN SLOT HOLD</span>
              <span style={{ fontWeight: 800, color: holdSeconds > 0 ? "#047857" : "#64748b" }}>{holdSeconds > 0 ? holdTimerStr : "Ready"}</span>
            </div>
            {recentTools.slice(0, 2).map((t, idx) => (
              <div key={idx} style={{ padding: "6px 10px", borderRadius: 9, background: "#f0fdfa", border: "1px solid #99f6e4", fontSize: 11, color: "#0f766e", fontWeight: 600 }}>
                ✅ Executed: {t.tool}
              </div>
            ))}
          </div>

          {/* Bottom Call Controls */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: "auto" }}>
            <button
              type="button"
              onClick={() => sendMessage("Mujhe human staff se baat karni hai")}
              style={{ padding: "9px 10px", borderRadius: 10, border: "1px solid #cbd5e1", background: "#f8fafc", color: "#334155", fontSize: 11, fontWeight: 700, cursor: "pointer" }}
            >
              ⏸️ PAUSE AI / HANDOFF
            </button>
            <button
              type="button"
              onClick={toggleLiveCall}
              style={{
                padding: "9px 10px",
                borderRadius: 10,
                border: "none",
                background: liveCallActive ? "#dc2626" : "#0d9488",
                color: "#fff",
                fontSize: 11,
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              {liveCallActive ? "🔴 END LIVE CALL" : "🎙️ LIVE AUDIO MONITOR"}
            </button>
          </div>
        </section>

        {/* COLUMN 2: LIVE OPD QUEUE & 11 BUILT-IN AI TOOLS */}
        <section
          style={{
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: 16,
            padding: 16,
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 4px 16px rgba(15, 23, 42, 0.04)",
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 800, color: "#0f172a", marginBottom: 10 }}>
            LIVE OPD QUEUE & 11 BUILT-IN AI TOOLS
          </div>

          {/* Live OPD Queue Monitor */}
          <div style={{ padding: 12, borderRadius: 12, background: "#f0fdfa", border: "1px solid #99f6e4", marginBottom: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 800, color: "#0f172a" }}>
                  {callingToken ? `NOW CALLING: TOKEN #${callingToken.token_number}` : "QUEUE READY (NO ACTIVE TOKENS)"}
                </div>
                <div style={{ fontSize: 11, color: "#475569" }}>
                  {callingToken ? `${callingToken.walkin_name || "Patient"} · ${callingToken.priority}` : "Use Staff Voice below to add walk-in"}
                </div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: 10, color: "#64748b" }}>Est. Wait</div>
                <div style={{ fontSize: 15, fontWeight: 800, color: "#0d9488" }}>{waitingCount * 15} mins</div>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 6 }}>
              {(queue.length > 0 ? queue.slice(0, 4) : [
                { id: "1", token_number: 1, walkin_name: "Demo", priority: "normal", status: "waiting" },
              ]).map((q) => (
                <div
                  key={q.id}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 8,
                    background: q.status === "in_consultation" ? "#0d9488" : "#ffffff",
                    color: q.status === "in_consultation" ? "#fff" : "#0f172a",
                    border: "1px solid #cbd5e1",
                    fontSize: 10,
                  }}
                >
                  <div style={{ fontWeight: 700 }}>Token #{q.token_number}</div>
                  <div style={{ opacity: 0.85 }}>{q.status}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Always-On Emergency Gate (108 Guard) */}
          <div
            style={{
              padding: "10px 12px",
              borderRadius: 12,
              background: redFlagAlert ? "#fef2f2" : "#fff7ed",
              border: redFlagAlert ? "1.5px solid #ef4444" : "1px solid #fed7aa",
              marginBottom: 12,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, fontWeight: 800, color: redFlagAlert ? "#b91c1c" : "#c2410c", marginBottom: 4 }}>
              <span>🚨 {redFlagAlert ? `RED FLAG DETECTED: ${redFlagAlert.toUpperCase()}` : "SCANNING LIVE SYMPTOMS · 0 Red Flags"}</span>
              <span style={{ color: redFlagAlert ? "#dc2626" : "#059669" }}>Status: {redFlagAlert ? "ESCALATED 108" : "SAFE"}</span>
            </div>
            <div style={{ fontSize: 11, color: "#64748b" }}>
              Pre-LLM detection: chest pain, breathing difficulty, heavy bleeding, unconsciousness
            </div>
          </div>

          {/* 11 Built-In AI Agent Tools Grid */}
          <div style={{ fontSize: 11, fontWeight: 700, color: "#475569", letterSpacing: "0.03em", marginBottom: 8 }}>
            11 BUILT-IN AI AGENT TOOLS
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8, marginBottom: 12 }}>
            {BUILTIN_TOOLS.map((t) => {
              const isHighlighted = activeTool === t.key;
              return (
                <div
                  key={t.key}
                  style={{
                    padding: "9px 10px",
                    borderRadius: 10,
                    background: isHighlighted ? "#ecfdf5" : "#f8fafc",
                    border: isHighlighted ? "1.5px solid #10b981" : "1px solid #e2e8f0",
                    fontSize: 11,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    minHeight: 54,
                  }}
                >
                  <div style={{ fontWeight: 700, color: "#0f172a", lineHeight: 1.3 }}>
                    {t.icon} {t.title}
                  </div>
                  <div style={{ fontSize: 10, color: isHighlighted ? "#059669" : "#64748b", fontWeight: 600, marginTop: 4 }}>
                    {isHighlighted ? "Executed Live ✓" : t.sub}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Staff Voice Mode Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              sendMessage(staffCmd, "staff");
            }}
            style={{
              marginTop: "auto",
              display: "flex",
              gap: 8,
              alignItems: "center",
              padding: "8px 10px",
              borderRadius: 12,
              background: "#f0fdfa",
              border: "1px solid #5eead4",
            }}
          >
            <span>🎙️</span>
            <input
              value={staffCmd}
              onChange={(e) => setStaffCmd(e.target.value)}
              placeholder='Staff Command: "Ramesh ka senior walk-in token bana do"...'
              style={{ flex: 1, background: "transparent", border: "none", outline: "none", fontSize: 12, color: "#0f172a" }}
            />
            <button type="submit" style={{ padding: "6px 12px", borderRadius: 8, border: "none", background: "#0d9488", color: "#fff", fontSize: 11, fontWeight: 700, cursor: "pointer" }}>
              Run
            </button>
          </form>
        </section>

        {/* COLUMN 3: 24/7 AUTONOMOUS BACKGROUND AUTOMATIONS & LIVE TELEMETRY */}
        <section
          style={{
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: 16,
            padding: 16,
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 4px 16px rgba(15, 23, 42, 0.04)",
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 800, color: "#0f172a", marginBottom: 4 }}>
            24/7 AUTONOMOUS BACKGROUND AUTOMATIONS
          </div>
          <div style={{ fontSize: 11, color: "#64748b", marginBottom: 12 }}>
            Live Activity Stream ({events.length} recorded audit events)
          </div>

          {/* Vertical Timeline */}
          <div className="smooth-scroll" style={{ flex: 1, display: "flex", flexDirection: "column", gap: 9, marginBottom: 12, overflowY: "auto", paddingRight: 2 }}>
            {PIPELINE_TIMELINE.map((p) => (
              <div
                key={p.title}
                style={{
                  display: "flex",
                  gap: 10,
                  alignItems: "flex-start",
                  padding: "9px 11px",
                  borderRadius: 12,
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                }}
              >
                <div
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 999,
                    background: "#ffffff",
                    border: `1.5px solid ${p.color}`,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: 13,
                    flexShrink: 0,
                  }}
                >
                  {p.icon}
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 700, color: "#0f172a" }}>
                    <span>{p.title}</span>
                    <span style={{ fontSize: 10, color: p.color }}>{p.time}</span>
                  </div>
                  <div style={{ fontSize: 11, color: "#64748b", marginTop: 2 }}>{p.desc}</div>
                </div>
              </div>
            ))}
          </div>

          {/* Bottom 3 Telemetry Mini-Cards */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, marginTop: "auto" }}>
            <div style={{ padding: 10, borderRadius: 10, background: "#f8fafc", border: "1px solid #e2e8f0" }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#0284c7" }}>Live Mic Buffer</div>
              <div style={{ fontSize: 14, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>64ms</div>
            </div>
            <div style={{ padding: 10, borderRadius: 10, background: "#f8fafc", border: "1px solid #e2e8f0" }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#059669" }}>DB Transactions</div>
              <div style={{ fontSize: 14, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>ACID + RLS</div>
            </div>
            <div style={{ padding: 10, borderRadius: 10, background: "#f8fafc", border: "1px solid #e2e8f0" }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#0d9488" }}>Audit Events</div>
              <div style={{ fontSize: 14, fontWeight: 800, color: "#0f172a", marginTop: 2 }}>{events.length}</div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
