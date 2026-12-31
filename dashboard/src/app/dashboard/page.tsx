"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE || "http://127.0.0.1:8000";
const DEFAULT_CLINIC_ID = "11111111-1111-1111-1111-111111111111";

type Clinic = { id: string; name: string; specialty_pack: string; shadow_mode: boolean };
type AutoEvent = { id: string; event_type: string; actor_type: string; created_at: string };
type QueueItem = { id: string; token_number: number; walkin_name: string | null; priority: string; status: string; doctor_name: string };
type ApptRecord = { id: string; slot_start: string; status: string; fee_amount: number; is_free_followup: boolean; patient_name: string; doctor_name: string };
type PatientRecord = { id: string; full_name: string; age_years: number | null; gender: string | null; phone_e164: string | null };
type DoctorRecord = { id: string; name: string; specialty: string; consultation_fee: number };
type ChatThread = { family_account_id: string; phone_e164: string; ai_paused: boolean; last_message: string | null };
type SavedMsg = { id: string; role: "user" | "agent"; content: string; red_flag: string | null; created_at: string };

const AUTOMATIONS = [
  { name: "WhatsApp 3s Debounce", desc: "Batches rapid messages into 1 AI turn", status: "ACTIVE" },
  { name: "24h & 2h Reminders", desc: "Auto-sends WABA appointment alerts", status: "ACTIVE" },
  { name: "No-Show Recovery (20m)", desc: "Marks no-show & sends rebook message", status: "ACTIVE" },
  { name: "Post-Visit Feedback (2h)", desc: "Sends rating after completed visit", status: "ACTIVE" },
  { name: "108 Red-Flag Gate", desc: "Pre-LLM emergency escalation", status: "ARMED" },
];

export default function ConnectedClinicDashboard() {
  const [tab, setTab] = useState<"records" | "chats" | "automations" | "staff">("records");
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
  const [staffCmd, setStaffCmd] = useState("");
  const [staffReply, setStaffReply] = useState("");

  const loadAll = async () => {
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
    loadAll();
    const id = setInterval(loadAll, 5000);
    return () => clearInterval(id);
  }, [clinicId]);

  useEffect(() => {
    if (!selectedFamilyId) return;
    fetch(`${API_BASE}/api/clinics/${clinicId}/chats/${selectedFamilyId}/messages`)
      .then((r) => r.json())
      .then((d) => setSavedMessages(d.messages || []))
      .catch(() => {});
  }, [selectedFamilyId, clinicId, events.length]);

  const runStaffCommand = async (cmdText: string) => {
    if (!cmdText.trim()) return;
    setStaffReply("Running...");
    const res = await fetch(`${API_BASE}/api/test-chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clinic_id: clinicId, phone_e164: "+910000000000", message: cmdText, role: "staff" }),
    }).then((r) => r.json());
    setStaffReply(res.reply || "Done");
    setStaffCmd("");
    await loadAll();
  };

  return (
    <div style={{ display: "flex", minHeight: "100vh", maxWidth: 1440, margin: "0 auto", background: "transparent" }}>
      {/* Light Mode Sidebar matching Main Voice Console */}
      <aside
        style={{
          width: 260,
          flexShrink: 0,
          padding: "20px 16px",
          background: "#ffffff",
          borderRight: "1px solid #cbd5e1",
          display: "flex",
          flexDirection: "column",
          gap: 18,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 3, padding: "6px 8px", borderRadius: 10, background: "#f0fdfa", border: "1px solid #99f6e4" }}>
            {[9, 16, 12, 18, 10].map((h, i) => (
              <span key={i} style={{ width: 3, height: h, borderRadius: 99, background: i % 2 === 0 ? "#0d9488" : "#0284c7" }} />
            ))}
          </div>
          <div>
            <div style={{ fontSize: 16, fontWeight: 800, color: "#0f172a", letterSpacing: "-0.02em" }}>ConverseAI</div>
            <div style={{ fontSize: 11, color: "#64748b", fontWeight: 500 }}>Clinic Records & Ops</div>
          </div>
        </div>

        <Link
          href="/"
          style={{
            padding: "9px 12px",
            borderRadius: 10,
            background: "#f0fdfa",
            color: "#0f766e",
            border: "1px solid #99f6e4",
            fontSize: 12,
            fontWeight: 700,
            textDecoration: "none",
            textAlign: "center",
          }}
        >
          ← Back to Voice AI Agent
        </Link>

        <nav style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 10, fontWeight: 700, color: "#64748b", letterSpacing: "0.05em", padding: "0 8px 2px" }}>
            DASHBOARD VIEWS
          </div>
          {[
            { id: "records", label: `Records & Queue (${appointments.length})` },
            { id: "chats", label: `Patient Chats (${chats.length})` },
            { id: "automations", label: "Automations & Logs" },
            { id: "staff", label: "Staff AI Command" },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id as any)}
              style={{
                textAlign: "left",
                padding: "10px 12px",
                borderRadius: 10,
                border: tab === t.id ? "1px solid #99f6e4" : "1px solid transparent",
                background: tab === t.id ? "#f0fdfa" : "transparent",
                color: tab === t.id ? "#0d9488" : "#334155",
                fontSize: 13,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {t.label}
            </button>
          ))}
        </nav>

        <div style={{ marginTop: "auto" }}>
          <div style={{ fontSize: 10, color: "#64748b", fontWeight: 700, letterSpacing: "0.05em", marginBottom: 6 }}>
            ACTIVE CLINIC BRAIN
          </div>
          <select
            value={clinicId}
            onChange={(e) => setClinicId(e.target.value)}
            style={{
              width: "100%",
              padding: "9px 10px",
              borderRadius: 10,
              background: "#f8fafc",
              color: "#0f172a",
              border: "1px solid #cbd5e1",
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {clinics.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="smooth-scroll" style={{ flex: 1, padding: 22, overflowY: "auto" }}>
        {tab === "records" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <section style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 18, boxShadow: "0 4px 16px rgba(15,23,42,0.04)" }}>
              <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>
                Booked Appointments ({appointments.length})
              </h2>
              {appointments.length === 0 ? (
                <p style={{ color: "#64748b", fontSize: 13, margin: 0 }}>No appointments yet.</p>
              ) : (
                appointments.map((a) => (
                  <div key={a.id} style={{ padding: "10px 0", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                    <div>
                      <strong style={{ color: "#0f172a" }}>{a.patient_name}</strong> → <span style={{ color: "#334155" }}>{a.doctor_name}</span>
                      <div style={{ fontSize: 11, color: "#64748b", marginTop: 2 }}>{new Date(a.slot_start).toLocaleString()} · ₹{a.fee_amount}</div>
                    </div>
                    <span style={{ color: "#059669", fontWeight: 700, fontSize: 12 }}>{a.status}</span>
                  </div>
                ))
              )}
            </section>

            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <section style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 18, boxShadow: "0 4px 16px rgba(15,23,42,0.04)" }}>
                <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>
                  Live Queue ({queue.length})
                </h2>
                {queue.length === 0 ? (
                  <p style={{ color: "#64748b", fontSize: 13, margin: 0 }}>No queue tokens today.</p>
                ) : (
                  queue.map((q) => (
                    <div key={q.id} style={{ padding: "8px 0", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                      <span><strong>#{q.token_number}</strong> {q.walkin_name || "Patient"} ({q.priority})</span>
                      <span style={{ color: "#0d9488", fontWeight: 700 }}>{q.status}</span>
                    </div>
                  ))
                )}
              </section>

              <section style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 18, boxShadow: "0 4px 16px rgba(15,23,42,0.04)" }}>
                <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>
                  Patients ({patients.length}) & Doctors ({doctors.length})
                </h2>
                {patients.map((p) => (
                  <div key={p.id} style={{ padding: "7px 0", borderBottom: "1px solid #e2e8f0", fontSize: 13, display: "flex", justifyContent: "space-between" }}>
                    <span><strong>{p.full_name}</strong> ({p.age_years || "-"}y)</span>
                    <span style={{ color: "#64748b" }}>{p.phone_e164}</span>
                  </div>
                ))}
                {doctors.map((d) => (
                  <div key={d.id} style={{ padding: "7px 0", borderBottom: "1px solid #e2e8f0", fontSize: 13, display: "flex", justifyContent: "space-between" }}>
                    <span><strong>{d.name}</strong> <span style={{ color: "#64748b" }}>({d.specialty})</span></span>
                    <span style={{ color: "#059669", fontWeight: 700 }}>₹{d.consultation_fee}</span>
                  </div>
                ))}
              </section>
            </div>
          </div>
        )}

        {tab === "chats" && (
          <div style={{ display: "grid", gridTemplateColumns: "300px 1fr", gap: 16, height: "calc(100vh - 60px)" }}>
            <section className="smooth-scroll" style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 14, overflowY: "auto" }}>
              <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>Patient Threads</h2>
              {chats.map((c) => (
                <button
                  key={c.family_account_id}
                  onClick={() => setSelectedFamilyId(c.family_account_id)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    padding: 10,
                    marginBottom: 8,
                    borderRadius: 10,
                    border: selectedFamilyId === c.family_account_id ? "1.5px solid #0d9488" : "1px solid #e2e8f0",
                    background: selectedFamilyId === c.family_account_id ? "#f0fdfa" : "#f8fafc",
                    color: "#0f172a",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ fontWeight: 700, fontSize: 13 }}>{c.phone_e164}</div>
                  <div style={{ fontSize: 11, color: "#64748b", marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {c.last_message || "No messages"}
                  </div>
                </button>
              ))}
            </section>
            <section className="smooth-scroll" style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 18, overflowY: "auto" }}>
              <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>Saved Chat History</h2>
              {savedMessages.map((m) => (
                <div key={m.id} style={{ marginBottom: 10, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start" }}>
                  <div
                    style={{
                      maxWidth: "80%",
                      padding: "10px 14px",
                      borderRadius: 12,
                      fontSize: 13,
                      lineHeight: 1.5,
                      background: m.role === "user" ? "#0284c7" : "#f0fdfa",
                      color: m.role === "user" ? "#ffffff" : "#0f172a",
                      border: m.role === "user" ? "none" : "1px solid #99f6e4",
                    }}
                  >
                    {m.content}
                  </div>
                </div>
              ))}
            </section>
          </div>
        )}

        {tab === "automations" && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <section style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 18 }}>
              <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>Active 24/7 Automations</h2>
              {AUTOMATIONS.map((a) => (
                <div key={a.name} style={{ padding: "10px 0", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13, color: "#0f172a" }}>{a.name}</div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>{a.desc}</div>
                  </div>
                  <span style={{ color: "#059669", fontSize: 11, fontWeight: 700, background: "#ecfdf5", padding: "3px 8px", borderRadius: 999 }}>{a.status}</span>
                </div>
              ))}
            </section>
            <section className="smooth-scroll" style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 18, maxHeight: 520, overflowY: "auto" }}>
              <h2 style={{ margin: "0 0 12px", fontSize: 15, fontWeight: 800, color: "#0f172a" }}>Audit & Execution Logs</h2>
              {events.map((ev) => (
                <div key={ev.id} style={{ padding: "8px 0", borderBottom: "1px solid #e2e8f0", fontSize: 13 }}>
                  <strong style={{ color: "#0284c7" }}>{ev.event_type}</strong>
                  <div style={{ fontSize: 11, color: "#64748b" }}>{ev.actor_type} · {new Date(ev.created_at).toLocaleString()}</div>
                </div>
              ))}
            </section>
          </div>
        )}

        {tab === "staff" && (
          <section style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: 16, padding: 20, maxWidth: 680, boxShadow: "0 4px 16px rgba(15,23,42,0.04)" }}>
            <h2 style={{ margin: "0 0 8px", fontSize: 16, fontWeight: 800, color: "#0f172a" }}>Staff AI Admin Command</h2>
            <p style={{ fontSize: 13, color: "#64748b", marginTop: 0 }}>Yahan se clinic/doctor add karein ya walk-in queue manage karein.</p>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
              {[
                "Ramesh ka senior walk-in token bana do",
                "Token 1 done mark karo",
                "Naya clinic add karo Glow Skin Clinic, Dermatology, Dr. Kapoor fee 700",
              ].map((p) => (
                <button
                  key={p}
                  onClick={() => runStaffCommand(p)}
                  style={{ fontSize: 12, padding: "6px 12px", borderRadius: 999, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1", cursor: "pointer", fontWeight: 500 }}
                >
                  {p}
                </button>
              ))}
            </div>
            <form onSubmit={(e) => { e.preventDefault(); runStaffCommand(staffCmd); }} style={{ display: "flex", gap: 8 }}>
              <input
                value={staffCmd}
                onChange={(e) => setStaffCmd(e.target.value)}
                placeholder="Staff command..."
                style={{ flex: 1, padding: 10, borderRadius: 10, background: "#f8fafc", color: "#0f172a", border: "1px solid #cbd5e1", fontSize: 13 }}
              />
              <button type="submit" style={{ padding: "10px 18px", borderRadius: 10, border: "none", background: "#0d9488", color: "#fff", fontWeight: 700, cursor: "pointer" }}>
                Run
              </button>
            </form>
            {staffReply && (
              <div style={{ marginTop: 14, padding: 12, borderRadius: 10, background: "#f0fdfa", border: "1px solid #99f6e4", fontSize: 13, color: "#0f172a" }}>
                {staffReply}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
