// Verbatim — audit trail.
// Every tool call, transcript, citation and approval decision is logged
// with a reference ID. In local dev the trail is persisted to
// src/data/audit-trail.json; on serverless it lives in memory for the
// lifetime of the instance and can be exported as JSON/CSV from the UI.

import fs from "fs";
import path from "path";

export interface AuditEntry {
  referenceId: string;
  timestamp: string;
  sessionId: string;
  actor: "agent" | "human";
  action: string;
  flow: string;
  transcript?: string;
  citations?: string[];
  detail: string;
  decision?: "approved" | "edited" | "rejected";
  amountInr?: number;
}

const FILE = path.join(process.cwd(), "src", "data", "audit-trail.json");

let entries: AuditEntry[] = [];
let counters: Record<string, number> = { AUD: 1041, VND: 200, CNT: 300, SES: 100 };
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = fs.readFileSync(FILE, "utf8");
    const parsed = JSON.parse(raw);
    entries = parsed.entries ?? [];
    counters = { ...counters, ...(parsed.counters ?? {}) };
  } catch {
    // No file yet — start fresh (serverless or first run).
  }
}

function persist() {
  try {
    fs.writeFileSync(FILE, JSON.stringify({ entries, counters }, null, 2), "utf8");
  } catch {
    // Serverless / read-only FS — in-memory only.
  }
}

export function nextRef(prefix: "AUD" | "VND" | "CNT" | "SES"): string {
  load();
  counters[prefix] = (counters[prefix] ?? 0) + 1;
  persist();
  if (prefix === "SES") return `VRB-SES-${counters[prefix]}`;
  return `VRB-${prefix}-2026-${counters[prefix]}`;
}

export function logEntry(e: Omit<AuditEntry, "timestamp">): AuditEntry {
  load();
  const entry: AuditEntry = { ...e, timestamp: new Date().toISOString() };
  entries.push(entry);
  persist();
  return entry;
}

export function listEntries(): AuditEntry[] {
  load();
  return [...entries].reverse();
}

export function toCsv(): string {
  load();
  const header = "reference_id,timestamp,session_id,actor,action,flow,decision,amount_inr,detail";
  const rows = entries.map((e) =>
    [e.referenceId, e.timestamp, e.sessionId, e.actor, e.action, e.flow, e.decision ?? "", e.amountInr ?? "", `"${e.detail.replace(/"/g, '""')}"`].join(",")
  );
  return [header, ...rows].join("\n");
}
