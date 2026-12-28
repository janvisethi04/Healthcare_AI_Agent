"use client";

import { useEffect, useRef, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "http://127.0.0.1:8000";
const DEMO_CLINIC_ID = "11111111-1111-1111-1111-111111111111";

type Doctor = { id: string; name: string; specialty: string };
type Token = {
  id: string;
  token_number: number;
  walkin_name: string | null;
  priority: "normal" | "senior" | "emergency";
  status: "waiting" | "on_hold" | "in_consultation" | "completed" | "skipped";
};
type PausedChat = { id: string; phone_e164: string; last_message_at: string };
type ChatMsg = { role: "user" | "agent"; text: string; redFlag?: string };
type AutoEvent = { id: string; event_type: string; actor_type: string; created_at: string };

export default function ClinicAgentHome() {
  const [tab, setTab] = useState<"agent" | "desk">("agent");
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [selectedDoctor, setSelectedDoctor] = useState<string>("");
  const [tokens, setTokens] = useState<Token[]>([]);
  const [inbox, setInbox] = useState<PausedChat[]>([]);
  const [events, setEvents] = useState<AutoEvent[]>([]);
  const [walkinName, setWalkinName] = useState("");
  const [priority, setPriority] = useState<"normal" | "senior" | "emergency">("normal");
  const [shadowMode, setShadowMode] = useState(true);

  // AI & Voice Agent state
  const [phone, setPhone] = useState("+919999999999");
  const [inputMsg, setInputMsg] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      role: "agent",
      text: "Namaste! Main Arogya Care Clinic ka AI & Voice Agent hoon. Aap Live Voice Call start karke ya chat mein doctor, treatments, fees, ya appointment booking ke baare mein pooch sakte hain.",
    },
  ]);
  const [sending, setSending] = useState(false);
  const [liveCallActive, setLiveCallActive] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string>("");
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const playNextTimeRef = useRef<number>(0);

  useEffect(() => {
    fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/doctors`)
      .then((r) => r.json())
      .then((d) => {
        setDoctors(d.doctors || []);
        if (d.doctors?.length) setSelectedDoctor(d.doctors[0].id);
      })
      .catch(() => {});
  }, []);

  const refreshAll = async () => {
    if (selectedDoctor) {
      const q = await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/queue?doctor_id=${selectedDoctor}`).then((r) => r.json());
      setTokens(q.tokens || []);
    }
    const [inb, auto] = await Promise.all([
      fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/inbox`).then((r) => r.json()),
      fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/automations`).then((r) => r.json()),
    ]);
    setInbox(inb.conversations || []);
    setEvents(auto.events || []);
  };

  useEffect(() => {
    refreshAll().catch(() => {});
    const id = setInterval(() => refreshAll().catch(() => {}), 5000);
    return () => clearInterval(id);
  }, [selectedDoctor]);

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
    setLiveStatus("");
  };

  const toggleLiveCall = async () => {
    if (liveCallActive) {
      stopLiveCall();
      return;
    }
    try {
      setLiveStatus("Connecting Gemini Live...");
      const wsBase = API_BASE.replace(/^http/, "ws");
      const ws = new WebSocket(`${wsBase}/ws/voice/live?clinic_id=${DEMO_CLINIC_ID}&phone=${encodeURIComponent(phone)}`);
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
            setLiveStatus("Live Speech-to-Speech Connected");
          } else if (msg.type === "interrupted") {
            playNextTimeRef.current = ctx.currentTime;
          } else if (msg.type === "error") {
            setLiveStatus(`Error: ${msg.message}`);
          }
        } catch {}
      };
      ws.onclose = () => stopLiveCall();
    } catch (err) {
      setLiveStatus("Mic permission ya backend connection fail hua.");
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
        body: JSON.stringify({ clinic_id: DEMO_CLINIC_ID, phone_e164: phone, message: trimmed }),
      });
      const data = await res.json();
      const reply = data.reply || (data.ai_paused ? "[AI paused — routed to human staff]" : "No reply");
      setMessages((prev) => [...prev, { role: "agent", text: reply, redFlag: data.red_flag }]);
      await refreshAll();
    } catch {
      setMessages((prev) => [...prev, { role: "agent", text: "Backend se connect nahi ho pa raha. Check karein ki API :8000 par chal rahi hai." }]);
    } finally {
      setSending(false);
    }
  };

  const addWalkIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walkinName.trim() || !selectedDoctor) return;
    await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/queue/walkin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ doctor_id: selectedDoctor, walkin_name: walkinName, priority }),
    });
    setWalkinName("");
    setPriority("normal");
    await refreshAll();
  };

  const updateStatus = async (tokenId: string, status: Token["status"]) => {
    await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/queue/${tokenId}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    await refreshAll();
  };

  const resumeAI = async (sessionId: string) => {
    await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/inbox/${sessionId}/resume`, { method: "POST" });
    await refreshAll();
  };

  const toggleShadow = async () => {
    const next = !shadowMode;
    await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/shadow-mode`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shadow_mode: next }),
    });
    setShadowMode(next);
  };

  return (
    <main style={{ maxWidth: 1080, margin: "0 auto", padding: 24 }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>Universal Clinic AI & Voice Agent</h1>
          <p style={{ margin: "4px 0 0", color: "#475569", fontSize: 13 }}>
            Autonomous Booking · Voice & WhatsApp · 24h/2h Reminders · No-Show Recovery
          </p>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            onClick={() => setTab("agent")}
            style={{
              padding: "8px 14px",
              borderRadius: 8,
              border: "1px solid #cbd5e1",
              background: tab === "agent" ? "#0f172a" : "#fff",
              color: tab === "agent" ? "#fff" : "#0f172a",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            AI & Voice Agent
          </button>
          <button
            onClick={() => setTab("desk")}
            style={{
              padding: "8px 14px",
              borderRadius: 8,
              border: "1px solid #cbd5e1",
              background: tab === "desk" ? "#0f172a" : "#fff",
              color: tab === "desk" ? "#fff" : "#0f172a",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            Receptionist Desk ({tokens.length})
          </button>
          <button
            onClick={toggleShadow}
            style={{
              padding: "8px 14px",
              borderRadius: 8,
              border: "1px solid #cbd5e1",
              background: shadowMode ? "#fef3c7" : "#dcfce7",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            {shadowMode ? "Shadow: ON" : "Live: ON"}
          </button>
        </div>
      </header>

      {tab === "agent" ? (
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 20 }}>
          <section style={{ background: "#fff", padding: 16, borderRadius: 12, border: "1px solid #e2e8f0", display: "flex", flexDirection: "column", height: 540 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 13, color: "#475569" }}>Patient Phone:</span>
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #cbd5e1", fontSize: 13 }}
                />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {liveStatus && <span style={{ fontSize: 12, color: "#15803d", fontWeight: 600 }}>{liveStatus}</span>}
                <button
                  type="button"
                  onClick={toggleLiveCall}
                  style={{
                    padding: "6px 12px",
                    borderRadius: 8,
                    border: "none",
                    background: liveCallActive ? "#dc2626" : "#16a34a",
                    color: "#fff",
                    cursor: "pointer",
                    fontSize: 13,
                    fontWeight: 600,
                  }}
                >
                  {liveCallActive ? "End Live Voice Call" : "Start Gemini Live Call"}
                </button>
              </div>
            </div>

            <div style={{ flex: 1, overflowY: "auto", padding: 10, background: "#f8fafc", borderRadius: 8, marginBottom: 12 }}>
              {messages.map((m, i) => (
                <div
                  key={i}
                  style={{
                    marginBottom: 10,
                    display: "flex",
                    justifyContent: m.role === "user" ? "flex-end" : "flex-start",
                  }}
                >
                  <div
                    style={{
                      maxWidth: "80%",
                      padding: "10px 14px",
                      borderRadius: 12,
                      fontSize: 14,
                      whiteSpace: "pre-wrap",
                      background: m.redFlag ? "#fee2e2" : m.role === "user" ? "#0f172a" : "#fff",
                      color: m.redFlag ? "#991b1b" : m.role === "user" ? "#fff" : "#0f172a",
                      border: m.role === "agent" ? "1px solid #e2e8f0" : "none",
                    }}
                  >
                    {m.text}
                  </div>
                </div>
              ))}
            </div>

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
                  style={{ fontSize: 12, padding: "4px 10px", borderRadius: 999, border: "1px solid #cbd5e1", background: "#f8fafc", cursor: "pointer" }}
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
                placeholder="Ya chat mein type karein..."
                value={inputMsg}
                onChange={(e) => setInputMsg(e.target.value)}
                style={{ flex: 1, padding: 10, borderRadius: 8, border: "1px solid #cbd5e1" }}
              />
              <button
                type="submit"
                disabled={sending}
                style={{ padding: "10px 18px", borderRadius: 8, border: "none", background: "#0f172a", color: "#fff", cursor: "pointer" }}
              >
                {sending ? "..." : "Send"}
              </button>
            </form>
          </section>

          <section style={{ background: "#fff", padding: 16, borderRadius: 12, border: "1px solid #e2e8f0", height: 540, overflowY: "auto" }}>
            <h2 style={{ marginTop: 0, fontSize: 16 }}>Autonomous Activity Log</h2>
            {events.length === 0 ? (
              <p style={{ color: "#64748b", fontSize: 13 }}>Abhi koi background automation event nahi aaya.</p>
            ) : (
              events.map((ev) => (
                <div key={ev.id} style={{ padding: "8px 0", borderBottom: "1px solid #f1f5f9", fontSize: 13 }}>
                  <div style={{ fontWeight: 600 }}>{ev.event_type}</div>
                  <div style={{ color: "#64748b", fontSize: 12 }}>
                    {ev.actor_type} · {new Date(ev.created_at).toLocaleTimeString()}
                  </div>
                </div>
              ))
            )}
          </section>
        </div>
      ) : (
        <>
          <section style={{ background: "#fff", padding: 16, borderRadius: 12, border: "1px solid #e2e8f0", marginBottom: 20 }}>
            <form onSubmit={addWalkIn} style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <select
                value={selectedDoctor}
                onChange={(e) => setSelectedDoctor(e.target.value)}
                style={{ padding: 8, borderRadius: 8, border: "1px solid #cbd5e1" }}
              >
                {doctors.map((d) => (
                  <option key={d.id} value={d.id}>{d.name} ({d.specialty})</option>
                ))}
              </select>
              <input
                placeholder="Walk-In Patient Name"
                value={walkinName}
                onChange={(e) => setWalkinName(e.target.value)}
                style={{ flex: 1, minWidth: 180, padding: 8, borderRadius: 8, border: "1px solid #cbd5e1" }}
              />
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as Token["priority"])}
                style={{ padding: 8, borderRadius: 8, border: "1px solid #cbd5e1" }}
              >
                <option value="normal">Normal</option>
                <option value="senior">Senior Citizen</option>
                <option value="emergency">Emergency</option>
              </select>
              <button
                type="submit"
                style={{ padding: "8px 16px", borderRadius: 8, border: "none", background: "#0f172a", color: "#fff", cursor: "pointer" }}
              >
                + 1-Click Walk-In
              </button>
            </form>
          </section>

          <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 20 }}>
            <section style={{ background: "#fff", padding: 16, borderRadius: 12, border: "1px solid #e2e8f0" }}>
              <h2 style={{ marginTop: 0, fontSize: 17 }}>Live OPD Queue</h2>
              {tokens.length === 0 ? (
                <p style={{ color: "#64748b" }}>No tokens in queue today.</p>
              ) : (
                tokens.map((t) => (
                  <div
                    key={t.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "10px 0",
                      borderBottom: "1px solid #f1f5f9",
                    }}
                  >
                    <div>
                      <strong>#{t.token_number}</strong> {t.walkin_name || "Booked Patient"}{" "}
                      <span style={{ fontSize: 12, padding: "2px 6px", borderRadius: 6, background: "#f1f5f9" }}>
                        {t.priority} · {t.status}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button onClick={() => updateStatus(t.id, "in_consultation")}>Start</button>
                      <button onClick={() => updateStatus(t.id, "on_hold")}>Hold</button>
                      <button onClick={() => updateStatus(t.id, "completed")}>Done</button>
                      <button onClick={() => updateStatus(t.id, "skipped")}>Skip</button>
                    </div>
                  </div>
                ))
              )}
            </section>

            <section style={{ background: "#fff", padding: 16, borderRadius: 12, border: "1px solid #e2e8f0" }}>
              <h2 style={{ marginTop: 0, fontSize: 17 }}>Human Takeover Inbox</h2>
              {inbox.length === 0 ? (
                <p style={{ color: "#64748b" }}>No paused chats.</p>
              ) : (
                inbox.map((c) => (
                  <div key={c.id} style={{ padding: "10px 0", borderBottom: "1px solid #f1f5f9" }}>
                    <div style={{ fontWeight: 600 }}>{c.phone_e164}</div>
                    <button onClick={() => resumeAI(c.id)} style={{ marginTop: 6 }}>
                      Resume AI
                    </button>
                  </div>
                ))
              )}
            </section>
          </div>
        </>
      )}
    </main>
  );
}
