"use client";

import { useEffect, useRef, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "http://127.0.0.1:8000";
const DEFAULT_CLINIC_ID = "11111111-1111-1111-1111-111111111111";

type Clinic = { id: string; name: string; specialty_pack: string; shadow_mode: boolean };
type ToolStep = { tool: string; ok: boolean };
type ChatMsg = { role: "user" | "agent"; text: string; redFlag?: string; tools?: ToolStep[] };
type AutoEvent = { id: string; event_type: string; actor_type: string; created_at: string };
type QueueItem = { id: string; token_number: number; walkin_name: string | null; priority: string; status: string; doctor_name: string };
type ApptRecord = { id: string; slot_start: string; status: string; fee_amount: number; is_free_followup: boolean; patient_name: string; doctor_name: string };
type PatientRecord = { id: string; full_name: string; age_years: number | null; gender: string | null; is_minor: boolean; phone_e164: string | null };
type DoctorRecord = { id: string; name: string; specialty: string; consultation_fee: number; followup_fee: number };
type ChatThread = { family_account_id: string; phone_e164: string; ai_paused: boolean; last_message: string | null; last_at: string | null };
type SavedMsg = { id: string; role: "user" | "agent"; content: string; red_flag: string | null; tool_trace_json: ToolStep[]; created_at: string };

const AUTOMATION_PIPELINES = [
  { name: "Gemini Live Voice", desc: "Speech-to-speech + mid-call DB tools", status: "LIVE" },
  { name: "3s WhatsApp Debounce", desc: "Batches rapid messages into 1 turn", status: "ACTIVE" },
  { name: "24h & 2h Reminders", desc: "Auto-sends WABA utility alerts", status: "ACTIVE" },
  { name: "No-Show Recovery", desc: "20m missed slot -> instant rebook", status: "ACTIVE" },
  { name: "108 Red-Flag Gate", desc: "Pre-LLM emergency escalation", status: "ARMED" },
];

const PATIENT_PROMPTS = [
  "Dr. Sharma kaunse treatments karti hain aur fees kya hai?",
  "Kal subah ka slot book karna hai",
  "Mujhe chest pain ho raha hai",
];

const STAFF_PROMPTS = [
  "Ramesh ka senior walk-in token bana do",
  "Token 1 done mark karo",
  "Naya clinic add karo Glow Skin Clinic, Dermatology, Dr. Kapoor fee 700",
  "Paused chats batao",
];

export default function AutonomousClinicAgentPage() {
  const [view, setView] = useState<"agent" | "chats" | "records">("agent");
  const [role, setRole] = useState<"patient" | "staff">("patient");
  const [clinics, setClinics] = useState<Clinic[]>([]);
  const [clinicId, setClinicId] = useState<string>(DEFAULT_CLINIC_ID);
  const [events, setEvents] = useState<AutoEvent[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [appointments, setAppointments] = useState<ApptRecord[]>([]);
  const [patients, setPatients] = useState<PatientRecord[]>([]);
  const [doctors, setDoctors] = useState<DoctorRecord[]>([]);
  const [chats, setChats] = useState<ChatThread[]>([]);
  const [selectedFamilyId, setSelectedFamilyId] = useState<string | null>(null);
  const [savedMessages, setSavedMessages] = useState<SavedMsg[]>([]);
  const [phone, setPhone] = useState("+919999999999");
  const [inputMsg, setInputMsg] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      role: "agent",
      text: "Namaste! Main ConverseAI ka Autonomous Clinic & Voice Agent hoon.\n• Patient Mode mein appointment, doctor, fees ya emergency triage test karein.\n• Staff Voice Mode mein sirf bol kar naya clinic add karein, walk-in token banayein, ya queue update karein.",
    },
  ]);
  const [sending, setSending] = useState(false);

  // Gemini Live Voice Call state
  const [liveCallActive, setLiveCallActive] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string>("Tap to start Gemini Live Speech-to-Speech");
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

  const refreshLiveFeed = async () => {
    try {
      const [auto, rec] = await Promise.all([
        fetch(`${API_BASE}/api/clinics/${clinicId}/automations`).then((r) => r.json()),
        fetch(`${API_BASE}/api/clinics/${clinicId}/records`).then((r) => r.json()),
      ]);
      setEvents(auto.events || []);
      setQueue(auto.queue || []);
      setAppointments(rec.appointments || []);
      setPatients(rec.patients || []);
      setDoctors(rec.doctors || []);
      setChats(rec.chats || []);
      if (!selectedFamilyId && rec.chats?.length) {
        setSelectedFamilyId(rec.chats[0].family_account_id);
      }
    } catch {}
  };

  const loadThreadMessages = async (famId: string) => {
    try {
      const res = await fetch(`${API_BASE}/api/clinics/${clinicId}/chats/${famId}/messages`).then((r) => r.json());
      setSavedMessages(res.messages || []);
    } catch {}
  };

  useEffect(() => {
    if (selectedFamilyId) loadThreadMessages(selectedFamilyId);
  }, [selectedFamilyId, clinicId, events.length]);

  useEffect(() => {
    loadClinics();
  }, []);

  useEffect(() => {
    refreshLiveFeed();
    const id = setInterval(refreshLiveFeed, 4000);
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
    setLiveStatus("Tap to start Gemini Live Speech-to-Speech");
  };

  const toggleLiveCall = async () => {
    if (liveCallActive) {
      stopLiveCall();
      return;
    }
    try {
      setLiveStatus("Connecting Gemini Live...");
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
            setLiveStatus(`Live (${role === "staff" ? "Staff Voice" : "Patient Voice"}) Connected`);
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
        body: JSON.stringify({ clinic_id: clinicId, phone_e164: phone, message: trimmed, role }),
      });
      const data = await res.json();
      const reply = data.reply || (data.ai_paused ? "[AI paused — escalated to clinic staff]" : "No reply");
      setMessages((prev) => [...prev, { role: "agent", text: reply, redFlag: data.red_flag, tools: data.tool_trace }]);
      await Promise.all([refreshLiveFeed(), loadClinics()]);
    } catch {
      setMessages((prev) => [...prev, { role: "agent", text: "Backend API se connect nahi ho pa raha." }]);
    } finally {
      setSending(false);
    }
  };

  const currentClinic = clinics.find((c) => c.id === clinicId);
  const prompts = role === "staff" ? STAFF_PROMPTS : PATIENT_PROMPTS;

  return (
    <div style={{ display: "flex", minHeight: "100vh", maxWidth: 1440, margin: "0 auto" }}>
      {/* Left Sidebar Navigation */}
      <aside
        style={{
          width: 250,
          flexShrink: 0,
          padding: "22px 16px",
          background: "rgba(10, 15, 28, 0.88)",
          backdropFilter: "blur(14px)",
          borderRight: "1px solid rgba(148, 163, 184, 0.12)",
          display: "flex",
          flexDirection: "column",
          gap: 22,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: 10,
              background: "linear-gradient(135deg, #10b981, #0ea5e9)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 800,
              color: "#022c22",
              fontSize: 15,
              flexShrink: 0,
            }}
          >
            CA
          </div>
          <div>
            <div style={{ fontSize: 15, fontWeight: 700, letterSpacing: "-0.02em" }}>ConverseAI</div>
            <div style={{ fontSize: 11, color: "#94a3b8" }}>Autonomous Clinic Agent</div>
          </div>
        </div>

        <nav style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: "#64748b", letterSpacing: "0.06em", padding: "0 8px 4px" }}>
            WORKSPACE
          </div>
          {[
            { id: "agent", label: "Voice & AI Agent" },
            { id: "chats", label: `Patient Chats (${chats.length})` },
            { id: "records", label: `Records (${appointments.length})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setView(t.id as "agent" | "chats" | "records")}
              style={{
                width: "100%",
                textAlign: "left",
                padding: "10px 12px",
                borderRadius: 10,
                border: view === t.id ? "1px solid rgba(56,189,248,0.3)" : "1px solid transparent",
                fontSize: 13,
                fontWeight: 600,
                cursor: "pointer",
                background: view === t.id ? "rgba(56, 189, 248, 0.12)" : "transparent",
                color: view === t.id ? "#38bdf8" : "#cbd5e1",
              }}
            >
              {t.label}
            </button>
          ))}
        </nav>

        <div>
          <div style={{ fontSize: 10, fontWeight: 700, color: "#64748b", letterSpacing: "0.06em", padding: "0 4px 6px" }}>
            VOICE & AGENT MODE
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, background: "#070b14", padding: 6, borderRadius: 12, border: "1px solid #1e293b" }}>
            <button
              type="button"
              onClick={() => {
                if (liveCallActive) stopLiveCall();
                setRole("patient");
              }}
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                border: "none",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                background: role === "patient" ? "#0284c7" : "transparent",
                color: role === "patient" ? "#fff" : "#94a3b8",
              }}
            >
              Patient Mode
            </button>
            <button
              type="button"
              onClick={() => {
                if (liveCallActive) stopLiveCall();
                setRole("staff");
              }}
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                border: "none",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                background: role === "staff" ? "#f59e0b" : "transparent",
                color: role === "staff" ? "#0f172a" : "#94a3b8",
              }}
            >
              Staff Voice Mode
            </button>
          </div>
        </div>

        <div style={{ marginTop: "auto" }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: "#64748b", letterSpacing: "0.06em", padding: "0 4px 6px" }}>
            ACTIVE CLINIC BRAIN
          </div>
          <select
            value={clinicId}
            onChange={(e) => setClinicId(e.target.value)}
            style={{
              width: "100%",
              padding: "9px 10px",
              borderRadius: 10,
              background: "#070b14",
              color: "#f8fafc",
              border: "1px solid #1e293b",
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
      </aside>

      {/* Main Content Area */}
      <main style={{ flex: 1, padding: "22px 24px", minWidth: 0 }}>

      {/* View 1: Voice & AI Agent | View 2: Patient Chats | View 3: Records & Actions */}
      {view === "chats" ? (
        <div style={{ display: "grid", gridTemplateColumns: "320px 1fr", gap: 20, height: 640 }}>
          <section
            style={{
              background: "rgba(15, 23, 42, 0.72)",
              border: "1px solid rgba(148, 163, 184, 0.14)",
              borderRadius: 18,
              padding: 16,
              overflowY: "auto",
            }}
          >
            <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 700 }}>All Patient Threads</h2>
            {chats.length === 0 ? (
              <p style={{ color: "#64748b", fontSize: 13 }}>Abhi koi patient chat save nahi hui hai.</p>
            ) : (
              chats.map((c) => (
                <button
                  key={c.family_account_id}
                  type="button"
                  onClick={() => setSelectedFamilyId(c.family_account_id)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    padding: "10px 12px",
                    marginBottom: 8,
                    borderRadius: 10,
                    border: selectedFamilyId === c.family_account_id ? "1px solid #38bdf8" : "1px solid #1e293b",
                    background: selectedFamilyId === c.family_account_id ? "rgba(56,189,248,0.1)" : "#070b14",
                    color: "#f8fafc",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, fontWeight: 600 }}>
                    <span>{c.phone_e164}</span>
                    {c.ai_paused && <span style={{ fontSize: 10, color: "#fbbf24" }}>PAUSED</span>}
                  </div>
                  <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {c.last_message || "No messages yet"}
                  </div>
                </button>
              ))
            )}
          </section>

          <section
            style={{
              background: "rgba(15, 23, 42, 0.72)",
              border: "1px solid rgba(148, 163, 184, 0.14)",
              borderRadius: 18,
              padding: 18,
              overflowY: "auto",
            }}
          >
            <h2 style={{ margin: "0 0 14px", fontSize: 15, fontWeight: 700 }}>Saved Conversation History</h2>
            {savedMessages.length === 0 ? (
              <p style={{ color: "#64748b", fontSize: 13 }}>Left side se kisi patient par click karein.</p>
            ) : (
              savedMessages.map((m) => (
                <div key={m.id} style={{ marginBottom: 12, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
                  <div
                    style={{
                      maxWidth: "80%",
                      padding: "10px 14px",
                      borderRadius: 12,
                      fontSize: 13,
                      whiteSpace: "pre-wrap",
                      background: m.red_flag ? "rgba(127,29,29,0.8)" : m.role === "user" ? "#0284c7" : "#1e293b",
                    }}
                  >
                    {m.content}
                  </div>
                  <span style={{ fontSize: 10, color: "#64748b", marginTop: 3 }}>
                    {new Date(m.created_at).toLocaleString()}
                  </span>
                </div>
              ))
            )}
          </section>
        </div>
      ) : view === "records" ? (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
          <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid rgba(148,163,184,0.14)", borderRadius: 18, padding: 18 }}>
            <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 700 }}>Booked Appointments ({appointments.length})</h2>
            {appointments.length === 0 ? (
              <p style={{ color: "#64748b", fontSize: 13 }}>Abhi koi appointment booked nahi hai.</p>
            ) : (
              appointments.map((a) => (
                <div key={a.id} style={{ padding: "10px 0", borderBottom: "1px solid #1e293b", fontSize: 13, display: "flex", justifyContent: "space-between" }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{a.patient_name} → {a.doctor_name}</div>
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>{new Date(a.slot_start).toLocaleString()} · ₹{a.fee_amount}</div>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, color: "#34d399" }}>{a.status}</span>
                </div>
              ))
            )}
          </section>

          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid rgba(148,163,184,0.14)", borderRadius: 18, padding: 18 }}>
              <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 700 }}>Registered Patients ({patients.length})</h2>
              {patients.length === 0 ? (
                <p style={{ color: "#64748b", fontSize: 13 }}>Abhi koi patient profile create nahi hua hai.</p>
              ) : (
                patients.map((p) => (
                  <div key={p.id} style={{ padding: "8px 0", borderBottom: "1px solid #1e293b", fontSize: 13, display: "flex", justifyContent: "space-between" }}>
                    <span><strong>{p.full_name}</strong> ({p.age_years || "-"}y, {p.gender || "-"})</span>
                    <span style={{ color: "#94a3b8", fontSize: 12 }}>{p.phone_e164}</span>
                  </div>
                ))
              )}
            </section>

            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid rgba(148,163,184,0.14)", borderRadius: 18, padding: 18 }}>
              <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 700 }}>Active Doctors ({doctors.length})</h2>
              {doctors.map((d) => (
                <div key={d.id} style={{ padding: "8px 0", borderBottom: "1px solid #1e293b", fontSize: 13, display: "flex", justifyContent: "space-between" }}>
                  <span><strong>{d.name}</strong> · {d.specialty}</span>
                  <span style={{ color: "#38bdf8" }}>₹{d.consultation_fee}</span>
                </div>
              ))}
            </section>
          </div>
        </div>
      ) : (
      <div style={{ display: "grid", gridTemplateColumns: "1.85fr 1fr", gap: 20 }}>
        {/* Left: Voice Studio + Live Agent Stream */}
        <section
          style={{
            background: "rgba(15, 23, 42, 0.72)",
            backdropFilter: "blur(12px)",
            border: "1px solid rgba(148, 163, 184, 0.14)",
            borderRadius: 18,
            padding: 20,
            display: "flex",
            flexDirection: "column",
            height: 640,
          }}
        >
          {/* Voice Orb Studio Banner */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "16px 18px",
              background: "linear-gradient(135deg, rgba(16,185,129,0.08), rgba(14,165,233,0.08))",
              borderRadius: 14,
              border: "1px solid rgba(56, 189, 248, 0.2)",
              marginBottom: 16,
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
              <div style={{ position: "relative", width: 48, height: 48, display: "flex", alignItems: "center", justifyContent: "center" }}>
                {liveCallActive && (
                  <span
                    className="orb-ring"
                    style={{
                      position: "absolute",
                      inset: 0,
                      borderRadius: 999,
                      border: "2px solid #34d399",
                    }}
                  />
                )}
                <div
                  className={liveCallActive ? "orb-live" : ""}
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 999,
                    background: liveCallActive
                      ? "radial-gradient(circle at 30% 30%, #6ee7b7, #059669)"
                      : role === "staff"
                      ? "radial-gradient(circle at 30% 30%, #fcd34d, #d97706)"
                      : "radial-gradient(circle at 30% 30%, #7dd3fc, #0284c7)",
                    boxShadow: liveCallActive ? "0 0 24px rgba(16,185,129,0.6)" : "0 0 16px rgba(56,189,248,0.35)",
                  }}
                />
              </div>
              <div>
                <div style={{ fontSize: 15, fontWeight: 700, display: "flex", alignItems: "center", gap: 8 }}>
                  {currentClinic ? currentClinic.name : "Clinic Voice Agent"}
                  <span
                    style={{
                      fontSize: 10,
                      padding: "2px 8px",
                      borderRadius: 999,
                      background: role === "staff" ? "rgba(245,158,11,0.18)" : "rgba(56,189,248,0.18)",
                      color: role === "staff" ? "#fbbf24" : "#38bdf8",
                      border: `1px solid ${role === "staff" ? "rgba(245,158,11,0.35)" : "rgba(56,189,248,0.35)"}`,
                    }}
                  >
                    {role === "staff" ? "STAFF VOICE" : "PATIENT VOICE"}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: liveCallActive ? "#34d399" : "#94a3b8", marginTop: 2 }}>{liveStatus}</div>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                title="Active Phone"
                style={{
                  width: 128,
                  padding: "8px 10px",
                  borderRadius: 10,
                  background: "#070b14",
                  color: "#e2e8f0",
                  border: "1px solid #334155",
                  fontSize: 12,
                }}
              />
              <button
                type="button"
                onClick={toggleLiveCall}
                style={{
                  padding: "10px 18px",
                  borderRadius: 10,
                  border: "none",
                  background: liveCallActive ? "#ef4444" : "linear-gradient(135deg, #10b981, #06b6d4)",
                  color: liveCallActive ? "#fff" : "#022c22",
                  fontWeight: 700,
                  fontSize: 13,
                  cursor: "pointer",
                  boxShadow: liveCallActive ? "0 0 18px rgba(239,68,68,0.4)" : "0 0 18px rgba(16,185,129,0.3)",
                }}
              >
                {liveCallActive ? "End Live Call" : "Start Gemini Live Call"}
              </button>
            </div>
          </div>

          {/* Conversation Stream */}
          <div style={{ flex: 1, overflowY: "auto", padding: "6px 6px", marginBottom: 12 }}>
            {messages.map((m, i) => (
              <div
                key={i}
                style={{
                  marginBottom: 14,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: m.role === "user" ? "flex-end" : "flex-start",
                }}
              >
                {m.tools && m.tools.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                    {m.tools.map((t, idx) => (
                      <span
                        key={idx}
                        style={{
                          fontSize: 11,
                          padding: "3px 9px",
                          borderRadius: 999,
                          background: t.ok ? "rgba(16,185,129,0.14)" : "rgba(239,68,68,0.14)",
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
                    padding: "12px 16px",
                    borderRadius: 14,
                    fontSize: 14,
                    lineHeight: 1.55,
                    whiteSpace: "pre-wrap",
                    background: m.redFlag
                      ? "rgba(127, 29, 29, 0.8)"
                      : m.role === "user"
                      ? "linear-gradient(135deg, #0284c7, #2563eb)"
                      : "rgba(30, 41, 59, 0.85)",
                    color: m.redFlag ? "#fecaca" : "#f8fafc",
                    border: m.redFlag ? "1px solid #ef4444" : "1px solid rgba(148,163,184,0.12)",
                  }}
                >
                  {m.text}
                </div>
              </div>
            ))}
          </div>

          {/* Role-Aware Sample Voice/Text Commands */}
          <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
            {prompts.map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => sendToAgent(sample)}
                style={{
                  fontSize: 12,
                  padding: "6px 11px",
                  borderRadius: 999,
                  border: "1px solid rgba(148,163,184,0.2)",
                  background: "rgba(7, 11, 20, 0.8)",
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
              placeholder={
                role === "staff"
                  ? "Staff Voice Command type karein (e.g. 'Ramesh ka walk-in token bana do')..."
                  : "Patient message ya booking request type karein..."
              }
              value={inputMsg}
              onChange={(e) => setInputMsg(e.target.value)}
              style={{
                flex: 1,
                padding: "12px 14px",
                borderRadius: 12,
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
                padding: "12px 22px",
                borderRadius: 12,
                border: "none",
                background: "linear-gradient(135deg, #38bdf8, #0ea5e9)",
                color: "#082f49",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              {sending ? "Running..." : "Send"}
            </button>
          </form>
        </section>

        {/* Right: Autonomous Pipelines + Live Queue & Execution Feed */}
        <div style={{ display: "flex", flexDirection: "column", gap: 16, height: 640 }}>
          <section
            style={{
              background: "rgba(15, 23, 42, 0.72)",
              backdropFilter: "blur(12px)",
              border: "1px solid rgba(148, 163, 184, 0.14)",
              borderRadius: 18,
              padding: 16,
            }}
          >
            <h2 style={{ margin: "0 0 10px", fontSize: 14, fontWeight: 700, color: "#f8fafc" }}>
              Autonomous Pipelines (24/7)
            </h2>
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {AUTOMATION_PIPELINES.map((p) => (
                <div
                  key={p.name}
                  style={{
                    padding: "8px 11px",
                    borderRadius: 10,
                    background: "rgba(7, 11, 20, 0.85)",
                    border: "1px solid #1e293b",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 600 }}>{p.name}</div>
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>{p.desc}</div>
                  </div>
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 700,
                      padding: "2px 8px",
                      borderRadius: 999,
                      background: "rgba(16,185,129,0.15)",
                      color: "#34d399",
                    }}
                  >
                    {p.status}
                  </span>
                </div>
              ))}
            </div>
          </section>

          <section
            style={{
              flex: 1,
              background: "rgba(15, 23, 42, 0.72)",
              backdropFilter: "blur(12px)",
              border: "1px solid rgba(148, 163, 184, 0.14)",
              borderRadius: 18,
              padding: 16,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            <h2 style={{ margin: "0 0 10px", fontSize: 14, fontWeight: 700, color: "#f8fafc" }}>
              Live Queue & Execution Feed
            </h2>
            <div style={{ flex: 1, overflowY: "auto", paddingRight: 4 }}>
              {queue.map((q) => (
                <div
                  key={q.id}
                  style={{
                    padding: "7px 10px",
                    marginBottom: 6,
                    borderRadius: 9,
                    background: "rgba(56, 189, 248, 0.08)",
                    border: "1px solid rgba(56, 189, 248, 0.2)",
                    fontSize: 12,
                    display: "flex",
                    justifyContent: "space-between",
                  }}
                >
                  <span>
                    <strong>#{q.token_number}</strong> {q.walkin_name || "Patient"} ({q.priority})
                  </span>
                  <span style={{ color: "#38bdf8", fontWeight: 600 }}>{q.status}</span>
                </div>
              ))}

              {events.length === 0 && queue.length === 0 ? (
                <p style={{ color: "#64748b", fontSize: 12, margin: 0 }}>
                  Voice ya chat command chalayein — live actions aur tokens yahan dikhenge.
                </p>
              ) : (
                events.map((ev) => (
                  <div key={ev.id} style={{ padding: "7px 2px", borderBottom: "1px solid #1e293b", fontSize: 12 }}>
                    <div style={{ fontWeight: 600, color: "#34d399" }}>{ev.event_type}</div>
                    <div style={{ color: "#64748b", fontSize: 11 }}>
                      {ev.actor_type} · {new Date(ev.created_at).toLocaleTimeString()}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
      )}
      </main>
    </div>
  );
}
