"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface Citation { docId: string; docTitle: string; section: string; excerpt: string }
interface Finding { title: string; detail: string; amountInr?: number; citation: Citation }
interface PlanStep { label: string; status: string; detail?: string }
interface AgentResult {
  referenceId: string; sessionId: string; flow: string; flowLabel: string;
  transcript: string; plan: PlanStep[]; summary: string; findings: Finding[];
  draft: { kind: string; subject?: string; body: string };
  citations: Citation[]; requiresApproval: boolean; approvalNote: string;
  latencyMs: number; engine: string; engineLabel: string; voiceConfirmation: string;
}
interface AuditEntry {
  referenceId: string; timestamp: string; sessionId: string; actor: string;
  action: string; flow: string; detail: string; decision?: string; amountInr?: number;
}

const EXAMPLES = [
  { label: "Partial audit check", text: "Verify invoice INV-4821 against contract CNT-104 and flag mismatches" },
  { label: "Vendor follow-up", text: "Chase the vendor on pending invoice INV-4821 and draft the email" },
  { label: "Contracting step", text: "Pull the payment terms from contract CNT-104 and log the renewal date" },
  { label: "Full-cycle review", text: "Do the full check on invoice INV-4821: audit it, chase the vendor and check the contract renewal" },
  { label: "Hinglish command", text: "arre um, INV-4821 ka audit karo na, mismatch flag karo" },
];

const inr = (n?: number) => (n == null ? "" : "₹" + n.toLocaleString("en-IN"));

export default function Home() {
  const [engine, setEngine] = useState("loading…");
  const [lang, setLang] = useState("en-IN");
  const [listening, setListening] = useState(false);
  const [speechSupported, setSpeechSupported] = useState(true);
  const [transcript, setTranscript] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AgentResult | null>(null);
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [editing, setEditing] = useState(false);
  const [editedText, setEditedText] = useState("");
  const [approvedRef, setApprovedRef] = useState("");
  const [undoMsg, setUndoMsg] = useState("");
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [spoken, setSpoken] = useState(false);
  const recogRef = useRef<any>(null);

  const loadAudit = useCallback(async () => {
    try {
      const r = await fetch("/api/audit");
      const j = await r.json();
      setAudit(j.entries ?? []);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    fetch("/api/agent").then((r) => r.json()).then((j) => setEngine(j.engine)).catch(() => setEngine("demo"));
    loadAudit();
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) setSpeechSupported(false);
  }, [loadAudit]);

  const speak = useCallback((text: string) => {
    if (!("speechSynthesis" in window) || !text) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang === "hi-IN" ? "hi-IN" : "en-IN";
    u.rate = 1;
    window.speechSynthesis.speak(u);
  }, [lang]);

  const runInstruction = useCallback(async (text: string) => {
    if (!text.trim()) return;
    setBusy(true); setError(""); setResult(null); setConfirmation(""); setEditing(false); setSpoken(false);
    setApprovedRef(""); setUndoMsg("");
    setTranscript(text);
    try {
      const r = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: text }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "Agent failed");
      setResult(j);
      setEditedText(j.draft?.body ?? "");
      if (j.voiceConfirmation) speak(j.voiceConfirmation);
    } catch (e: any) {
      setError(e.message || "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }, [speak]);

  const toggleMic = useCallback(() => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) { setSpeechSupported(false); return; }
    if (listening) {
      recogRef.current?.stop();
      setListening(false);
      return;
    }
    const rec = new SR();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = (ev: any) => {
      let interim = "", final = "";
      for (let i = 0; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) final += ev.results[i][0].transcript;
        else interim += ev.results[i][0].transcript;
      }
      setTranscript(final || interim);
      if (final) runInstruction(final);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recogRef.current = rec;
    setListening(true);
    rec.start();
  }, [listening, lang, runInstruction]);

  const decide = useCallback(async (decision: "approved" | "edited" | "rejected") => {
    if (!result) return;
    setBusy(true);
    try {
      const r = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve", referenceId: result.referenceId, decision, editedText: decision === "edited" ? editedText : undefined }),
      });
      const j = await r.json();
      setConfirmation(j.confirmation || "");
      if (j.ok) {
        speak(j.confirmation);
        setSpoken(true);
        if (decision !== "rejected") setApprovedRef(result.referenceId);
        loadAudit();
      }
    } finally {
      setBusy(false);
    }
  }, [result, editedText, speak, loadAudit]);

  const undoApproved = useCallback(async () => {
    if (!approvedRef) return;
    setBusy(true);
    try {
      const r = await fetch("/api/ledger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "undo", referenceId: approvedRef }),
      });
      const j = await r.json();
      if (j.ok) {
        const reversals = j.reversals ?? (j.reversal ? [j.reversal] : []);
        const refs = reversals.map((x: any) => x.referenceId).join(", ");
        setUndoMsg(`Undone — reversal${reversals.length === 1 ? "" : "s"} ${refs} posted. The original entr${reversals.length === 1 ? "y is" : "ies are"} kept in the ledger, marked reversed; nothing was silently deleted.`);
        setApprovedRef("");
      } else {
        setUndoMsg(j.reason || "Undo failed.");
      }
      loadAudit();
    } catch {
      setUndoMsg("Undo failed — could not reach the ledger.");
    } finally {
      setBusy(false);
    }
  }, [approvedRef, loadAudit]);

  return (
    <div className="wrap">
      <header>
        <div>
          <div className="logo">VERBATIM<span>.</span></div>
          <div className="tagline">Spoken. Verified. On record. — voice-first audit &amp; vendor operations</div>
        </div>
        <span className={`badge ${engine.startsWith("Gemini") ? "live" : ""}`}>{engine}</span>
      </header>

      <div className="notice">
        Demo build for the Build with Google Gemini hackathon (PS-02). All vendors, invoices and contracts are
        <b> synthetic sample data</b> — no real PwC / Google Maps client data. Nothing that changes money or vendor
        status executes before a human approves it.
      </div>

      <div className="panel console">
        <h2>Voice console</h2>
        {listening && <div className="wave"><i /><i /><i /><i /><i /></div>}
        <button className={`mic ${listening ? "listening" : ""}`} onClick={toggleMic} disabled={busy} title="Tap to speak">
          {listening ? "■" : "🎙"}
        </button>
        <div style={{ fontSize: 13, color: "#93a3c4" }}>
          {listening ? "Listening… speak now (English, Hindi or Hinglish)" : speechSupported ? "Tap the mic and speak, or type below" : "Mic input needs Chrome — type below or use an example"}
        </div>
        <div className="transcript">
          {transcript ? <span>“{transcript}”</span> : <span className="hint">Live transcript appears here…</span>}
        </div>
        <div className="row">
          <select value={lang} onChange={(e) => setLang(e.target.value)} aria-label="Recognition language">
            <option value="en-IN">English (India)</option>
            <option value="hi-IN">हिन्दी (Hindi)</option>
          </select>
          <button className="btn primary" disabled={busy || !transcript.trim()} onClick={() => runInstruction(transcript)}>
            {busy ? "Working…" : "Run instruction"}
          </button>
        </div>
        <div className="row">
          {EXAMPLES.map((ex) => (
            <button key={ex.label} className="btn" disabled={busy} onClick={() => runInstruction(ex.text)}>
              {ex.label}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="err" style={{ marginTop: 16 }}>{error}</div>}

      {result && (
        <>
          <div className="panel">
            <h2>{result.flowLabel} <span style={{ color: "#93a3c4", fontWeight: 400, fontSize: 13 }}>· {result.referenceId}</span></h2>
            <p style={{ lineHeight: 1.6, fontSize: 15 }}>{result.summary}</p>
            <div className="meta">
              <span>Session {result.sessionId}</span>
              <span>{result.latencyMs} ms</span>
              <span>{result.engineLabel}</span>
              <span>{result.citations.length} citation{result.citations.length === 1 ? "" : "s"}</span>
            </div>
            <h3>Agent plan</h3>
            <ul className="steps">
              {result.plan.map((s, i) => (
                <li key={i}><span className="tick">✓</span><span>{s.label}</span>{s.detail && <span className="detail">{s.detail}</span>}</li>
              ))}
            </ul>
            {result.findings.length > 0 && (
              <>
                <h3>Findings</h3>
                {result.findings.map((f, i) => (
                  <div className="finding" key={i}>
                    <b>{f.title}</b>{f.amountInr != null && <span className="amt">{inr(f.amountInr)}</span>}
                    <div style={{ marginTop: 4 }}>{f.detail}</div>
                    <div className="cite">Source: <code>{f.citation.docId}</code> — {f.citation.docTitle}, §{f.citation.section}</div>
                  </div>
                ))}
              </>
            )}
            {result.citations.length > 0 && (
              <>
                <h3>Grounded in</h3>
                {result.citations.map((c, i) => (
                  <div className="cite" key={i}>
                    <code>{c.docId}</code> {c.docTitle} — §{c.section}: “{c.excerpt}”
                  </div>
                ))}
              </>
            )}
          </div>

          {result.requiresApproval && !confirmation && (
            <div className="panel approval">
              <h2>Human approval required</h2>
              <p style={{ fontSize: 14, color: "#93a3c4", lineHeight: 1.5, marginBottom: 12 }}>{result.approvalNote}</p>
              {result.draft.subject && <p style={{ fontSize: 14, marginBottom: 8 }}><b>{result.draft.subject}</b></p>}
              {editing ? (
                <textarea value={editedText} onChange={(e) => setEditedText(e.target.value)} />
              ) : (
                <div className="draft">{result.draft.body}</div>
              )}
              <div className="row" style={{ marginTop: 14, justifyContent: "flex-start" }}>
                {!editing && <button className="btn approve" disabled={busy} onClick={() => decide("approved")}>✓ Approve</button>}
                {editing
                  ? <button className="btn approve" disabled={busy} onClick={() => decide("edited")}>✓ Approve with edits</button>
                  : <button className="btn" disabled={busy} onClick={() => setEditing(true)}>✎ Edit</button>}
                <button className="btn reject" disabled={busy} onClick={() => decide("rejected")}>✕ Reject</button>
              </div>
            </div>
          )}

          {confirmation && (
            <div className="confirm">
              <b>Done.</b> {confirmation}
              {spoken && <div style={{ marginTop: 6, fontSize: 13 }}>🔊 Spoken back by voice with the reference ID.</div>}
              {approvedRef && (
                <div style={{ marginTop: 10 }}>
                  <button className="btn" disabled={busy} onClick={undoApproved}>↩ Undo this ledger entry</button>
                  <span style={{ fontSize: 13, color: "#93a3c4", marginLeft: 8 }}>Undo posts a reversal — the original stays on record.</span>
                </div>
              )}
              {undoMsg && <div style={{ marginTop: 8, fontSize: 13 }}>{undoMsg}</div>}
            </div>
          )}
        </>
      )}

      <div className="panel">
        <h2>Audit trail</h2>
        <p style={{ fontSize: 13, color: "#93a3c4", marginBottom: 12 }}>
          Every tool call, transcript, citation and approval decision — replayable by reference ID.
        </p>
        <div className="row" style={{ justifyContent: "flex-start", marginBottom: 12 }}>
          <button className="btn" onClick={loadAudit}>↻ Refresh</button>
          <a className="btn" href="/api/audit?format=csv" download>⬇ Export CSV</a>
        </div>
        {audit.length === 0 ? (
          <p style={{ color: "#93a3c4", fontSize: 14 }}>No entries yet — run a voice instruction above.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead><tr><th>Reference</th><th>Time</th><th>Actor</th><th>Action</th><th>Detail</th></tr></thead>
              <tbody>
                {audit.slice(0, 25).map((a, i) => (
                  <tr key={i}>
                    <td><span className="ref">{a.referenceId}</span></td>
                    <td>{new Date(a.timestamp).toLocaleString("en-IN")}</td>
                    <td>{a.actor}{a.decision ? ` · ${a.decision}` : ""}</td>
                    <td>{a.action}{a.amountInr != null ? ` · ${inr(a.amountInr)}` : ""}</td>
                    <td>{a.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="foot">
        Verbatim — built for Build with Google Gemini (Hack2skill), PS-02 Voice-Driven Agentic Workflow Automation.
        Built by Madhav Madupu. Sample data only. Gemini Live adapter (gemini-3.8-live) implemented in src/lib/live.ts;
        enable with a server key on Cloud Run. Demo voice uses the browser Web Speech API + the Gemini text adapter
        (gemini-2.5-flash) when GEMINI_API_KEY is set, otherwise a transparent on-device demo engine.
      </div>
    </div>
  );
}
