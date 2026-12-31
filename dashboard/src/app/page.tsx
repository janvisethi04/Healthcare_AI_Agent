"use client";

import { useEffect, useRef, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "http://127.0.0.1:8000";
const DEFAULT_CLINIC_ID = "11111111-1111-1111-1111-111111111111";

type Clinic = { id: string; name: string; specialty_pack: string };
type ToolStep = { tool: string; ok: boolean };
type ChatMsg = { role: "user" | "agent"; text: string; redFlag?: string; tools?: ToolStep[] };
type AutoEvent = { id: string; event_type: string; actor_type: string; created_at: string };
type QueueItem = { id: string; token_number: number; walkin_name: string | null; priority: string; status: string };
type ApptRecord = { id: string; slot_start: string; status: string; fee_amount: number; patient_name: string; doctor_name: string };
type PatientRecord = { id: string; full_name: string; age_years: number | null; gender: string | null; phone_e164: string | null };
type DoctorRecord = { id: string; name: string; specialty: string; consultation_fee: number };
type ChatThread = { family_account_id: string; phone_e164: string; ai_paused: boolean; last_message: string | null };
type SavedMsg = { id: string; role: "user" | "agent"; content: string; created_at: string };

const AUTOMATIONS = [
  { name: "WhatsApp 3s Debounce", desc: "Batches rapid messages into 1 turn", status: "ACTIVE" },
  { name: "24h & 2h Reminders", desc: "Auto-sends WABA appointment alerts", status: "ACTIVE" },
  { name: "No-Show Recovery (20m)", desc: "Marks no-show & sends rebook link", status: "ACTIVE" },
  { name: "Post-Visit Feedback (2h)", desc: "Sends rating after completed visit", status: "ACTIVE" },
  { name: "108 Red-Flag Gate", desc: "Pre-LLM emergency escalation", status: "ARMED" },
];

export default function SplitVoiceAgentAndDashboard() {
  const [role, setRole] = useState<"patient" | "staff">("patient");
  const [dashTab, setDashTab] = useState<"live" | "chats" | "directory" | "automations">("live");
  const [clinics, setClinics] = useState<Clinic[]>([]);
  const [clinicId, setClinicId] = useState<string>(DEFAULT_CLINIC_ID);
  const [phone, setPhone] = useState("+919999999999");
  const [inputMsg, setInputMsg] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [sending, setSending] = useState(false);

  // Dashboard live data (auto-fills from Voice/Chat actions)
  const [events, setEvents] = useState<AutoEvent[]>([]);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [appointments, setAppointments] = useState<ApptRecord[]>([]);
  const [patients, setPatients] = useState<PatientRecord[]>([]);
  const [doctors, setDoctors] = useState<DoctorRecord[]>([]);
  const [chats, setChats] = useState<ChatThread[]>([]);
  const [selectedFamilyId, setSelectedFamilyId] = useState<string | null>(null);
  const [savedMessages, setSavedMessages] = useState<SavedMsg[]>([]);

  // Low-latency Gemini Live Speech-to-Speech state
  const [liveCallActive, setLiveCallActive] = useState(false);
  const [liveStatus, setLiveStatus] = useState("Tap Orb to Speak (Gemini Live)");
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const playNextTimeRef = useRef<number>(0);

  const refreshDashboard = async () => {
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
      setPatients(rec.patients || []);
      setDoctors(rec.doctors || []);
      setChats(rec.chats || []);
      if (!selectedFamilyId && rec.chats?.length) setSelectedFamilyId(rec.chats[0].family_account_id);
    } catch {}
  };

  useEffect(() => {
    refreshDashboard();
    const id = setInterval(refreshDashboard, 3000);
    return () => clearInterval(id);
  }, [clinicId]);

  useEffect(() => {
    if (!selectedFamilyId) return;
    fetch(`${API_BASE}/api/clinics/${clinicId}/chats/${selectedFamilyId}/messages`)
      .then((r) => r.json())
      .then((d) => setSavedMessages(d.messages || []))
      .catch(() => {});
  }, [selectedFamilyId, clinicId, events.length, messages.length]);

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
    setLiveStatus("Tap Orb to Speak (Gemini Live)");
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
      // 1024 frames (~64ms) for 4x lower voice latency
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
            setLiveStatus(`Live (${role === "staff" ? "Staff" : "Patient"}) · Low-Latency Audio`);
          } else if (msg.type === "interrupted") {
            playNextTimeRef.current = ctx.currentTime;
          } else if (msg.type === "transcript") {
            setMessages((prev) => [...prev, { role: msg.role, text: msg.text, tools: msg.tools }]);
            refreshDashboard();
          } else if (msg.type === "tool_executed") {
            refreshDashboard();
          } else if (msg.type === "error") {
            setLiveStatus(`Error: ${msg.message}`);
          }
        } catch {}
      };
      ws.onclose = () => stopLiveCall();
    } catch {
      setLiveStatus("Mic permission ya HTTPS connection check karein");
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
      const reply = data.reply || (data.ai_paused ? "[Escalated to clinic staff]" : "No reply");
      setMessages((prev) => [...prev, { role: "agent", text: reply, redFlag: data.red_flag, tools: data.tool_trace }]);
      await refreshDashboard();
    } catch {
      setMessages((prev) => [...prev, { role: "agent", text: "Backend se connect nahi ho pa raha." }]);
    } finally {
      setSending(false);
    }
  };

  const prompts =
    role === "staff"
      ? ["Ramesh ka senior walk-in token bana do", "Token 1 done mark karo", "Naya clinic add karo Glow Skin Clinic, Dermatology, Dr. Kapoor fee 700"]
      : ["Dr. Sharma ki fees aur treatments?", "Kal subah 10 baje Dr. Sharma ka slot book karo", "Mujhe chest pain ho raha hai"];

  return (
    <div style={{ display: "grid", gridTemplateColumns: "420px 1fr", minHeight: "100vh", background: "#050811" }}>
      {/* LEFT SIDE: PURE VOICE & AI AGENT */}
      <aside
        style={{
          borderRight: "1px solid rgba(148,163,184,0.14)",
          background: "linear-gradient(180deg, rgba(15,23,42,0.85), rgba(7,11,20,0.98))",
          padding: 18,
          display: "flex",
          flexDirection: "column",
          height: "100vh",
        }}
      >
        {/* Agent Mode & Clinic */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 14 }}>
          <div style={{ display: "flex", background: "#070b14", padding: 3, borderRadius: 9, border: "1px solid #1e293b" }}>
            <button
              onClick={() => { if (liveCallActive) stopLiveCall(); setRole("patient"); }}
              style={{
                padding: "5px 10px", borderRadius: 7, border: "none", fontSize: 11, fontWeight: 700, cursor: "pointer",
                background: role === "patient" ? "#0284c7" : "transparent", color: role === "patient" ? "#fff" : "#94a3b8",
              }}
            >
              Patient
            </button>
            <button
              onClick={() => { if (liveCallActive) stopLiveCall(); setRole("staff"); }}
              style={{
                padding: "5px 10px", borderRadius: 7, border: "none", fontSize: 11, fontWeight: 700, cursor: "pointer",
                background: role === "staff" ? "#f59e0b" : "transparent", color: role === "staff" ? "#0f172a" : "#94a3b8",
              }}
            >
              Staff Voice
            </button>
          </div>

          <select
            value={clinicId}
            onChange={(e) => setClinicId(e.target.value)}
            style={{ maxWidth: 190, padding: "6px 8px", borderRadius: 8, background: "#070b14", color: "#e2e8f0", border: "1px solid #1e293b", fontSize: 11 }}
          >
            {clinics.length === 0 ? (
              <option value={DEFAULT_CLINIC_ID}>Arogya Care</option>
            ) : (
              clinics.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)
            )}
          </select>
        </div>

        {/* Centered Voice Orb */}
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", padding: "14px 0 12px", borderBottom: "1px solid #1e293b", marginBottom: 12 }}>
          <button
            type="button"
            onClick={toggleLiveCall}
            style={{
              position: "relative", width: 104, height: 104, borderRadius: 999, border: "none", background: "transparent",
              cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 10,
            }}
          >
            {liveCallActive && <span className="orb-ring" style={{ position: "absolute", inset: -8, borderRadius: 999, border: "2px solid #34d399" }} />}
            <div
              className={liveCallActive ? "orb-live" : ""}
              style={{
                width: 96, height: 96, borderRadius: 999,
                background: liveCallActive
                  ? "radial-gradient(circle at 30% 30%, #6ee7b7, #059669)"
                  : role === "staff"
                  ? "radial-gradient(circle at 30% 30%, #fcd34d, #d97706)"
                  : "radial-gradient(circle at 30% 30%, #7dd3fc, #0284c7)",
                display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
                color: "#fff", fontWeight: 800, fontSize: 12,
              }}
            >
              <span>{liveCallActive ? "END" : "SPEAK"}</span>
              <span style={{ fontSize: 10, fontWeight: 500, opacity: 0.85 }}>Gemini Live</span>
            </div>
          </button>
          <div style={{ fontSize: 12, color: liveCallActive ? "#34d399" : "#94a3b8", textAlign: "center" }}>{liveStatus}</div>
        </div>

        {/* Live Voice & Chat Transcript */}
        <div style={{ flex: 1, overflowY: "auto", paddingRight: 4, marginBottom: 10 }}>
          {messages.length === 0 ? (
            <p style={{ color: "#64748b", fontSize: 12, textAlign: "center", marginTop: 24 }}>
              Orb par tap karke bolein ya neeche type karein — jo bhi aap book/add karenge, right side Dashboard mein live fill hoga.
            </p>
          ) : (
            messages.map((m, i) => (
              <div key={i} style={{ marginBottom: 10, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
                {m.tools && m.tools.length > 0 && (
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 4 }}>
                    {m.tools.map((t, idx) => (
                      <span key={idx} style={{ fontSize: 10, padding: "2px 6px", borderRadius: 999, background: "rgba(16,185,129,0.15)", color: "#34d399" }}>
                        ✓ {t.tool}
                      </span>
                    ))}
                  </div>
                )}
                <div
                  style={{
                    maxWidth: "90%", padding: "8px 12px", borderRadius: 12, fontSize: 13, lineHeight: 1.45, whiteSpace: "pre-wrap",
                    background: m.redFlag ? "#7f1d1d" : m.role === "user" ? "#0284c7" : "#1e293b", color: "#f8fafc",
                  }}
                >
                  {m.text}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Quick Prompts */}
        <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 8 }}>
          {prompts.map((p) => (
            <button
              key={p}
              onClick={() => sendToAgent(p)}
              style={{ fontSize: 11, padding: "4px 8px", borderRadius: 999, background: "#070b14", border: "1px solid #334155", color: "#cbd5e1", cursor: "pointer" }}
            >
              {p}
            </button>
          ))}
        </div>

        <form onSubmit={(e) => { e.preventDefault(); sendToAgent(inputMsg); }} style={{ display: "flex", gap: 6 }}>
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            style={{ width: 108, padding: "9px 8px", borderRadius: 9, background: "#070b14", color: "#94a3b8", border: "1px solid #1e293b", fontSize: 11 }}
          />
          <input
            value={inputMsg}
            onChange={(e) => setInputMsg(e.target.value)}
            placeholder="Type message..."
            style={{ flex: 1, padding: "9px 10px", borderRadius: 9, background: "#070b14", color: "#fff", border: "1px solid #334155", fontSize: 13 }}
          />
          <button type="submit" disabled={sending} style={{ padding: "9px 14px", borderRadius: 9, border: "none", background: "#38bdf8", color: "#082f49", fontWeight: 700, cursor: "pointer" }}>
            {sending ? "..." : "Send"}
          </button>
        </form>
      </aside>

      {/* RIGHT SIDE: LIVE CONNECTED DASHBOARD */}
      <main style={{ padding: 22, overflowY: "auto", height: "100vh" }}>
        <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18, flexWrap: "wrap", gap: 10 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>Live Connected Clinic Dashboard</h1>
            <p style={{ margin: "2px 0 0", fontSize: 12, color: "#94a3b8" }}>
              Voice Agent ke har action se yeh tables automatically fill hoti hain
            </p>
          </div>
          <div style={{ display: "flex", gap: 6, background: "#0f172a", padding: 4, borderRadius: 10, border: "1px solid #1e293b" }}>
            {[
              { id: "live", label: `Bookings & Queue (${appointments.length + queue.length})` },
              { id: "chats", label: `Patient Chats (${chats.length})` },
              { id: "directory", label: `Patients & Doctors (${patients.length})` },
              { id: "automations", label: "Automations" },
            ].map((t) => (
              <button
                key={t.id}
                onClick={() => setDashTab(t.id as any)}
                style={{
                  padding: "6px 11px", borderRadius: 7, border: "none", fontSize: 12, fontWeight: 600, cursor: "pointer",
                  background: dashTab === t.id ? "#1e293b" : "transparent", color: dashTab === t.id ? "#38bdf8" : "#94a3b8",
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </header>

        {dashTab === "live" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 16 }}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Appointments ({appointments.length})</h2>
              {appointments.length === 0 ? <p style={{ color: "#64748b", fontSize: 13 }}>Voice Agent se slot book karein — yahan turant dikhega.</p> : appointments.map((a) => (
                <div key={a.id} style={{ padding: "9px 0", borderBottom: "1px solid #1e293b", display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                  <div>
                    <strong>{a.patient_name}</strong> → {a.doctor_name}
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>{new Date(a.slot_start).toLocaleString()} · ₹{a.fee_amount}</div>
                  </div>
                  <span style={{ color: "#34d399", fontWeight: 700, fontSize: 12 }}>{a.status}</span>
                </div>
              ))}
            </section>

            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 16 }}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Live OPD Queue ({queue.length})</h2>
              {queue.length === 0 ? <p style={{ color: "#64748b", fontSize: 13 }}>Staff Voice se walk-in token banayein — yahan turant dikhega.</p> : queue.map((q) => (
                <div key={q.id} style={{ padding: "9px 0", borderBottom: "1px solid #1e293b", display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                  <span><strong>#{q.token_number}</strong> {q.walkin_name || "Patient"} ({q.priority})</span>
                  <span style={{ color: "#38bdf8", fontWeight: 600 }}>{q.status}</span>
                </div>
              ))}
            </section>
          </div>
        )}

        {dashTab === "chats" && (
          <div style={{ display: "grid", gridTemplateColumns: "240px 1fr", gap: 16, height: "calc(100vh - 130px)" }}>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 12, overflowY: "auto" }}>
              {chats.map((c) => (
                <button
                  key={c.family_account_id}
                  onClick={() => setSelectedFamilyId(c.family_account_id)}
                  style={{
                    width: "100%", textAlign: "left", padding: 10, marginBottom: 6, borderRadius: 9, cursor: "pointer",
                    border: selectedFamilyId === c.family_account_id ? "1px solid #38bdf8" : "1px solid #1e293b",
                    background: "#070b14", color: "#fff",
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{c.phone_e164}</div>
                  <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 2 }}>{c.last_message || "No messages"}</div>
                </button>
              ))}
            </section>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 16, overflowY: "auto" }}>
              {savedMessages.map((m) => (
                <div key={m.id} style={{ marginBottom: 10, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
                  <div style={{ maxWidth: "80%", padding: "9px 13px", borderRadius: 12, fontSize: 13, background: m.role === "user" ? "#0284c7" : "#1e293b" }}>
                    {m.content}
                  </div>
                </div>
              ))}
            </section>
          </div>
        )}

        {dashTab === "directory" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 16 }}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Registered Patients ({patients.length})</h2>
              {patients.map((p) => (
                <div key={p.id} style={{ padding: "8px 0", borderBottom: "1px solid #1e293b", display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                  <span><strong>{p.full_name}</strong> ({p.age_years || "-"}y, {p.gender || "-"})</span>
                  <span style={{ color: "#94a3b8" }}>{p.phone_e164}</span>
                </div>
              ))}
            </section>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 16 }}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Active Doctors ({doctors.length})</h2>
              {doctors.map((d) => (
                <div key={d.id} style={{ padding: "8px 0", borderBottom: "1px solid #1e293b", display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                  <span><strong>{d.name}</strong> · {d.specialty}</span>
                  <span style={{ color: "#34d399" }}>₹{d.consultation_fee}</span>
                </div>
              ))}
            </section>
          </div>
        )}

        {dashTab === "automations" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 16 }}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Active 24/7 Automations</h2>
              {AUTOMATIONS.map((a) => (
                <div key={a.name} style={{ padding: "9px 0", borderBottom: "1px solid #1e293b", display: "flex", justifyContent: "space-between" }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{a.name}</div>
                    <div style={{ fontSize: 11, color: "#94a3b8" }}>{a.desc}</div>
                  </div>
                  <span style={{ color: "#34d399", fontSize: 11, fontWeight: 700 }}>{a.status}</span>
                </div>
              ))}
            </section>
            <section style={{ background: "rgba(15,23,42,0.72)", border: "1px solid #1e293b", borderRadius: 14, padding: 16 }}>
              <h2 style={{ margin: "0 0 10px", fontSize: 15 }}>Live Audit Logs</h2>
              {events.map((ev) => (
                <div key={ev.id} style={{ padding: "7px 0", borderBottom: "1px solid #1e293b", fontSize: 12 }}>
                  <strong style={{ color: "#38bdf8" }}>{ev.event_type}</strong>
                  <div style={{ fontSize: 11, color: "#64748b" }}>{ev.actor_type} · {new Date(ev.created_at).toLocaleTimeString()}</div>
                </div>
              ))}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
