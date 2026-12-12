"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface Citation { docId: string; docTitle: string; section: string; excerpt: string }
interface Finding { title: string; detail: string; amountInr?: number; citation: Citation }
interface PlanStep { label: string; status: string; detail?: string }
interface AgentResult {
  referenceId: string; approvalToken?: string; sessionId: string; flow: string; flowLabel: string;
  transcript: string; plan: PlanStep[]; summary: string; findings: Finding[];
  draft: { kind: string; subject?: string; body: string };
  citations: Citation[]; requiresApproval: boolean; approvalNote: string;
  latencyMs: number; engine: string; engineLabel: string; voiceConfirmation: string;
  assumedIds?: string[]; invoiceId?: string; contractId?: string; followupTriggered?: boolean;
}
interface AuditEntry {
  referenceId: string; timestamp: string; sessionId: string; actor: string;
  action: string; flow: string; detail: string; decision?: string; amountInr?: number;
  transcript?: string; citations?: string[];
}
interface LedgerRow {
  referenceId: string; type: string; amountInr?: number; status: "posted" | "reversed";
  reversalOf?: string; timestamp: string; invoiceId?: string; contractId?: string;
}

const EXAMPLES = [
  { label: "Partial audit check", text: "Verify invoice INV-4821 against contract CNT-104 and flag mismatches" },
  { label: "Vendor follow-up", text: "Chase the vendor on pending invoice INV-4821 and draft the email" },
  { label: "Contracting step", text: "Pull the payment terms from contract CNT-104 and log the renewal date" },
  { label: "Full-cycle review", text: "Do the full check on invoice INV-4821: audit it, chase the vendor and check the contract renewal" },
  { label: "Hinglish command", text: "arre um, INV-4821 ka audit karo na, mismatch flag karo" },
];

const inr = (n?: number) => (n == null ? "" : "₹" + n.toLocaleString("en-IN"));

// fetch that sends the demo passphrase (only asked for when the server says it is required, once per tab).
let askKey: Promise<string | null> | null = null;
async function api(url: string, init?: RequestInit): Promise<Response> {
  const send = () =>
    fetch(url, { ...init, headers: { ...init?.headers, "x-verbatim-key": sessionStorage.getItem("verbatim-key") ?? "" } });
  const r = await send();
  if (r.status !== 401) return r;
  askKey ??= Promise.resolve(window.prompt("This demo is passphrase protected. Enter the demo passphrase:"));
  const key = await askKey;
  askKey = null;
  if (key) sessionStorage.setItem("verbatim-key", key);
  return key ? send() : r;
}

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
  const [ledger, setLedger] = useState<LedgerRow[]>([]);
  const [spoken, setSpoken] = useState(false);
  const recogRef = useRef<any>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);

  const badge = result?.engineLabel ?? engine; // engine that answered the last result, probe label until then

  useEffect(() => {
    if (result) resultHeadingRef.current?.focus();
  }, [result]);

  const loadAudit = useCallback(async () => {
    try {
      const r = await api("/api/audit");
      const j = await r.json();
      setAudit(j.entries ?? []);
    } catch { /* ignore */ }
  }, []);

  const loadLedger = useCallback(async () => {
    try {
      const r = await api("/api/ledger");
      const j = await r.json();
      setLedger(j.entries ?? []);
    } catch { /* ignore */ }
  }, []);

  // One request at a time on mount: the three loads in parallel can land
  // on different warm serverless instances, and each instance has its own
  // in-memory ledger and audit trail.
  useEffect(() => {
    (async () => {
      try {
        const j = await (await api("/api/agent")).json();
        setEngine(j.engine);
      } catch { setEngine("demo"); }
      await loadAudit();
      await loadLedger();
    })();
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) setSpeechSupported(false);
  }, [loadAudit, loadLedger]);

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
      const r = await api("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transcript: text }),
      });
      const j = await r.json().catch(() => null);
      if (!j) throw new Error("The agent could not be reached. Please try again.");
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
    rec.onerror = (ev: any) => {
      setListening(false);
      if (["not-allowed", "service-not-allowed", "audio-capture"].includes(ev?.error)) {
        setError("Microphone unavailable (permission denied or no mic). Type your command in the console above or use an example instead.");
      }
    };
    recogRef.current = rec;
    setListening(true);
    rec.start();
  }, [listening, lang, runInstruction]);

  const decide = useCallback(async (decision: "approved" | "edited" | "rejected") => {
    if (!result) return;
    setBusy(true); setError("");
    try {
      const r = await api("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve", referenceId: result.referenceId, approvalToken: result.approvalToken, decision, editedText: decision === "edited" ? editedText : undefined }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j?.ok) {
        setError(j?.error || j?.reason || "Approval failed. Please try again.");
        return;
      }
      setConfirmation(j.confirmation || "");
      speak(j.confirmation);
      setSpoken(true);
      if (decision !== "rejected") setApprovedRef(result.referenceId);
      loadAudit();
      loadLedger();
    } catch {
      setError("Approval failed. Please try again.");
    } finally {
      setBusy(false);
    }
  }, [result, editedText, speak, loadAudit, loadLedger]);

  const exportCsv = useCallback(async () => {
    try {
      const r = await api("/api/audit?format=csv");
      if (!r.ok) throw new Error();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await r.blob());
      a.download = "verbatim-audit-trail.csv";
      a.click();
      URL.revokeObjectURL(a.href);
    } catch {
      setError("CSV export failed. Please try again.");
    }
  }, []);

  // The hints let the server rebuild the approval's entries from the
  // invoice and contract on file if the approval was recorded on another
  // serverless instance; without them it falls back to the demo defaults.
  const undoRef = useCallback(async (ref: string, hint?: { invoiceId?: string; contractId?: string; followupTriggered?: boolean }) => {
    setBusy(true);
    try {
      const r = await api("/api/ledger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "undo", referenceId: ref, ...hint }),
      });
      const j = await r.json();
      if (j.ok) {
        const reversals = j.reversals ?? (j.reversal ? [j.reversal] : []);
        const refs = reversals.map((x: any) => x.referenceId).join(", ");
        setUndoMsg(`Undone. Reversal${reversals.length === 1 ? "" : "s"} ${refs} posted. The original entr${reversals.length === 1 ? "y is" : "ies are"} kept in the ledger, marked reversed; nothing was silently deleted.`);
        if (ref === approvedRef) setApprovedRef("");
      } else {
        setUndoMsg(j.reason || "Undo failed.");
      }
      loadAudit();
      loadLedger();
    } catch {
      setUndoMsg("Undo failed: could not reach the ledger.");
    } finally {
      setBusy(false);
    }
  }, [approvedRef, loadAudit, loadLedger]);

  return (
    <div className="wrap">
      <header>
        <div>
          <div className="logo">VERBATIM<span>.</span></div>
          <div className="tagline">Spoken. Verified. On record. Voice-first audit &amp; vendor operations</div>
        </div>
        <span className={`badge ${badge.startsWith("Gemini") ? "live" : ""}`}>{badge}</span>
      </header>

      <div className="notice">
        Demo build for the Build with Google Gemini hackathon (PS-02). All vendors, invoices and contracts are
        <b> synthetic sample data</b>, with no real PwC / Google Maps client data. Nothing that changes money or vendor
        status executes before a human approves it.
      </div>

      <div className="panel console">
        <h2>Voice console</h2>
        {listening && <div className="wave"><i /><i /><i /><i /><i /></div>}
        <button className={`mic ${listening ? "listening" : ""}`} onClick={toggleMic} disabled={busy} title="Tap to speak" aria-label={listening ? "Stop listening" : "Tap to speak"}>
          {listening ? "■" : "🎙"}
        </button>
        <div className="sub">
          {listening ? "Listening… speak now (English, Hindi or Hinglish)" : speechSupported ? "Tap the mic and speak, or type your command below" : "Mic input needs Chrome. Type your command below or use an example"}
        </div>
        <textarea
          className="transcript"
          value={transcript}
          rows={2}
          aria-label="Instruction (type or speak; Enter to run, Shift+Enter for a new line)"
          placeholder="Type a command in English, Hindi or Hinglish, or tap the mic. Press Enter to run."
          onChange={(e) => setTranscript(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!busy) runInstruction(transcript);
            }
          }}
        />
        <div className="row">
          <select value={lang} onChange={(e) => setLang(e.target.value)} aria-label="Recognition language">
            <option value="en-IN">English (India)</option>
            <option value="hi-IN">हिन्दी (Hindi)</option>
          </select>
          <button className="btn primary" disabled={busy || !transcript.trim()} onClick={() => runInstruction(transcript)}>
            {busy ? "Working…" : "Run instruction"}
          </button>
        </div>
        <div className="row examples">
          {EXAMPLES.map((ex) => (
            <button key={ex.label} className="btn" disabled={busy} onClick={() => runInstruction(ex.text)}>
              {ex.label}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="err" aria-live="polite">{error}</div>}

      {result && (
        <>
          <div className="panel" aria-live="polite">
            <h2 ref={resultHeadingRef} tabIndex={-1}>{result.flowLabel} <small>· {result.referenceId}</small></h2>
            <p className="lead">{result.summary}</p>
            <div className="meta">
              <span>Session {result.sessionId}</span>
              <span>{result.latencyMs} ms</span>
              <span>{result.engineLabel}</span>
              {result.assumedIds?.map((id) => <span key={id}>Assumed {id}, no ID heard</span>)}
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
                    <div className="cite">Source: <code>{f.citation.docId}</code>, {f.citation.docTitle}, §{f.citation.section}</div>
                  </div>
                ))}
              </>
            )}
            {result.citations.length > 0 && (
              <>
                <h3>Grounded in</h3>
                {result.citations.map((c, i) => (
                  <div className="cite" key={i}>
                    <code>{c.docId}</code> {c.docTitle}, §{c.section}: “{c.excerpt}”
                  </div>
                ))}
              </>
            )}
          </div>

          {result.requiresApproval && !confirmation && (
            <div className="panel approval">
              <h2>Human approval required</h2>
              <p className="sub" style={{ marginBottom: 14 }}>{result.approvalNote}</p>
              {result.draft.subject && <p style={{ marginBottom: 8 }}><b>{result.draft.subject}</b></p>}
              {editing ? (
                <textarea value={editedText} onChange={(e) => setEditedText(e.target.value)} />
              ) : (
                <div className="draft">{result.draft.body}</div>
              )}
              <div className="row start">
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
              {spoken && <div className="more">🔊 Spoken back by voice with the reference ID.</div>}
              {approvedRef && (
                <div className="row">
                  <button className="btn" disabled={busy} onClick={() => undoRef(approvedRef, { invoiceId: result?.invoiceId, contractId: result?.contractId, followupTriggered: result?.followupTriggered })}>↩ Undo this ledger entry</button>
                  <span className="sub">Undo posts a reversal. The original stays on record.</span>
                </div>
              )}
              {undoMsg && <div className="more">{undoMsg}</div>}
            </div>
          )}
        </>
      )}

      <div className="panel">
        <h2>Ledger</h2>
        <p className="sub" style={{ marginBottom: 14 }}>
          Approved actions post here once per idempotency key. Undo reverses every posted entry under that reference and adds a reversal entry; nothing is deleted.
          State lives in the server function and can reset on a cold start. If an approval was recorded on another server instance, undo rebuilds its entries from the invoice and contract on file before reversing them.
        </p>
        <div className="row start" style={{ marginBottom: 12 }}>
          <button className="btn" onClick={loadLedger}>↻ Refresh</button>
        </div>
        {undoMsg && !confirmation && <p className="sub" style={{ marginBottom: 12 }} aria-live="polite">{undoMsg}</p>}
        {ledger.length === 0 ? (
          <p className="sub">No ledger entries yet. Approve a result above to post one.</p>
        ) : (
          <div className="tablewrap">
            <table>
              <thead><tr><th>Reference</th><th>Type</th><th>Amount</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {ledger.slice(0, 25).map((l, i) => (
                  <tr key={i}>
                    <td><span className="ref">{l.referenceId}</span></td>
                    <td>{l.type}{l.reversalOf ? ` of ${l.reversalOf}` : ""}</td>
                    <td>{inr(l.amountInr)}</td>
                    <td>{l.status}</td>
                    <td>
                      {l.status === "posted" && l.type !== "reversal" && (
                        <button className="btn" disabled={busy} onClick={() => undoRef(l.referenceId, { invoiceId: l.invoiceId, contractId: l.contractId })} aria-label={`Undo ${l.referenceId}`}>↩ Undo</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="panel">
        <h2>Audit trail</h2>
        <p className="sub" style={{ marginBottom: 14 }}>
          Every tool call and approval decision is logged under a reference ID.
        </p>
        <div className="row start" style={{ marginBottom: 12 }}>
          <button className="btn" onClick={loadAudit}>↻ Refresh</button>
          <button className="btn" onClick={exportCsv}>⬇ Export CSV</button>
        </div>
        {audit.length === 0 ? (
          <p className="sub">No entries yet. Run an instruction above.</p>
        ) : (
          <div className="tablewrap">
            <table>
              <thead><tr><th>Reference</th><th>Time</th><th>Actor</th><th>Action</th><th>Detail</th></tr></thead>
              <tbody>
                {audit.slice(0, 25).map((a, i) => (
                  <tr key={i}>
                    <td><span className="ref">{a.referenceId}</span></td>
                    <td>{new Date(a.timestamp).toLocaleString("en-IN")}</td>
                    <td>{a.actor}{a.decision ? ` · ${a.decision}` : ""}</td>
                    <td>{a.action}{a.amountInr != null ? ` · ${inr(a.amountInr)}` : ""}</td>
                    <td>
                      {a.detail}
                      {(a.transcript || a.citations?.length) && (
                        <details>
                          <summary>Transcript and citations</summary>
                          {a.transcript && <div>Said: “{a.transcript}”</div>}
                          {a.citations?.length ? <div>Cited: {a.citations.join("; ")}</div> : null}
                        </details>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="foot">
        Verbatim, built for Build with Google Gemini (Hack2skill), PS-02 Voice-Driven Agentic Workflow Automation.
        Built by Madhav Madupu. Sample data only. A Gemini Live adapter (gemini-3.8-live) is coded in src/lib/live.ts but not wired:
        declarations only, no WebSocket, no /api/live route. Demo voice uses the browser Web Speech API + the Gemini text adapter
        (gemini-3.5-flash-lite to classify, gemini-3.8-flash to draft) on Vertex AI when it is configured, otherwise a transparent on-device demo engine.
      </div>
    </div>
  );
}
