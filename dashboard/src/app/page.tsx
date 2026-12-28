"use client";

import { useEffect, useState } from "react";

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

export default function ReceptionistDeskPage() {
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [selectedDoctor, setSelectedDoctor] = useState<string>("");
  const [tokens, setTokens] = useState<Token[]>([]);
  const [inbox, setInbox] = useState<PausedChat[]>([]);
  const [walkinName, setWalkinName] = useState("");
  const [priority, setPriority] = useState<"normal" | "senior" | "emergency">("normal");
  const [shadowMode, setShadowMode] = useState(true);

  useEffect(() => {
    fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/doctors`)
      .then((r) => r.json())
      .then((d) => {
        setDoctors(d.doctors || []);
        if (d.doctors?.length) setSelectedDoctor(d.doctors[0].id);
      })
      .catch(() => {});
  }, []);

  const refreshQueueAndInbox = async () => {
    if (selectedDoctor) {
      const q = await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/queue?doctor_id=${selectedDoctor}`).then((r) => r.json());
      setTokens(q.tokens || []);
    }
    const inb = await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/inbox`).then((r) => r.json());
    setInbox(inb.conversations || []);
  };

  // 5-second reliable polling for rush-hour clinic desk
  useEffect(() => {
    refreshQueueAndInbox().catch(() => {});
    const id = setInterval(() => refreshQueueAndInbox().catch(() => {}), 5000);
    return () => clearInterval(id);
  }, [selectedDoctor]);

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
    await refreshQueueAndInbox();
  };

  const updateStatus = async (tokenId: string, status: Token["status"]) => {
    await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/queue/${tokenId}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    await refreshQueueAndInbox();
  };

  const resumeAI = async (sessionId: string) => {
    await fetch(`${API_BASE}/api/clinics/${DEMO_CLINIC_ID}/inbox/${sessionId}/resume`, { method: "POST" });
    await refreshQueueAndInbox();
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
    <main style={{ maxWidth: 1000, margin: "0 auto", padding: 24 }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>Clinic AI — Receptionist Desk</h1>
          <p style={{ margin: "4px 0 0", color: "#475569", fontSize: 14 }}>Auto-refreshing every 5 seconds</p>
        </div>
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
          {shadowMode ? "Shadow Mode: ON (Safe Test)" : "Live Mode: ON"}
        </button>
      </header>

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
    </main>
  );
}
