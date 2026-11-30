// Verbatim — idempotent ledger with undo.
// Every money/status-changing action approved by a human is posted here
// exactly once per idempotency key. A posted entry is never deleted:
// undo marks it "reversed" and posts a NEW reversal entry.
// Same load/persist pattern as audit.ts: file-backed JSON in local dev,
// in-memory only on serverless (read-only FS), overridable via
// VERBATIM_DATA_DIR so tests run against a temp dir.

import path from "path";
import { logEntry, nextRef } from "./audit";
import { loadJson, saveJson } from "./store";

export interface LedgerEntry {
  idempotencyKey: string;
  referenceId: string;
  type: "payment_hold" | "vendor_email_sent" | "renewal_log" | "reversal";
  amountInr?: number;
  invoiceId?: string;
  contractId?: string;
  status: "posted" | "reversed";
  reversalOf?: string;
  timestamp: string;
}

// Writable data dir is overridable so tests can run against a temp dir
// without touching the tracked data (set VERBATIM_DATA_DIR).
const DATA_DIR = process.env.VERBATIM_DATA_DIR ?? path.join(process.cwd(), "src", "data");
const FILE = path.join(DATA_DIR, "ledger.json");

let entries: LedgerEntry[] = [];
let loaded = false;
let frozen = false; // corrupt file with no backup: never write over it

function load() {
  if (loaded) return;
  loaded = true;
  const r = loadJson<{ entries?: LedgerEntry[] }>(FILE);
  frozen = r.frozen;
  entries = r.data?.entries ?? []; // no file yet (serverless or first run), or frozen
}

function persist() {
  if (frozen) return;
  try {
    saveJson(FILE, { entries });
  } catch {
    // Serverless / read-only FS — in-memory only.
  }
}

export function postEntry(
  idempotencyKey: string,
  entry: Omit<LedgerEntry, "idempotencyKey" | "status" | "timestamp">
): { entry: LedgerEntry; deduped: boolean } {
  load();
  const existing = entries.find((e) => e.idempotencyKey === idempotencyKey);
  if (existing) {
    logEntry({
      referenceId: existing.referenceId,
      sessionId: existing.referenceId,
      actor: "agent",
      action: "ledger_write_deduped",
      flow: "ledger",
      detail: `Duplicate ledger write ignored for idempotency key ${idempotencyKey}; existing entry ${existing.referenceId} (${existing.type}) already posted. No second entry created.`,
      amountInr: existing.amountInr,
    });
    return { entry: existing, deduped: true };
  }

  const posted: LedgerEntry = {
    idempotencyKey,
    ...entry,
    // Never store NaN/Infinity as an amount.
    amountInr: Number.isFinite(entry.amountInr) ? entry.amountInr : undefined,
    status: "posted",
    timestamp: new Date().toISOString(),
  };
  entries.push(posted);
  persist();
  logEntry({
    referenceId: posted.referenceId,
    sessionId: posted.referenceId,
    actor: "agent",
    action: "ledger_write_posted",
    flow: "ledger",
    detail: `Ledger entry posted: ${posted.type} ${posted.referenceId} (idempotency key ${idempotencyKey})${posted.amountInr !== undefined ? `, ₹${posted.amountInr.toLocaleString("en-IN")}` : ""}${posted.invoiceId ? `, invoice ${posted.invoiceId}` : ""}${posted.contractId ? `, contract ${posted.contractId}` : ""}.`,
    amountInr: posted.amountInr,
  });
  return { entry: posted, deduped: false };
}

const REVERSAL_REFUSED = (ref: string) =>
  `Ledger entry ${ref} is a reversal and cannot be undone. Undo the original entry instead.`;

/** Reverse one posted entry in place (never deletes it) and post a new
 *  reversal entry. Shared by undoEntry (single) and undoAll (a whole
 *  chain, e.g. the three entries of one full-cycle approval). */
function reverseOne(original: LedgerEntry): LedgerEntry {
  original.status = "reversed";
  const reversal: LedgerEntry = {
    idempotencyKey: `undo-${original.referenceId}-${original.type}`,
    referenceId: nextRef("REV"),
    type: "reversal",
    amountInr: original.amountInr,
    invoiceId: original.invoiceId,
    contractId: original.contractId,
    status: "posted",
    reversalOf: original.referenceId,
    timestamp: new Date().toISOString(),
  };
  entries.push(reversal);

  logEntry({
    referenceId: original.referenceId,
    sessionId: original.referenceId,
    actor: "human",
    action: "ledger_undo",
    flow: "ledger",
    detail: `Human undid ledger entry ${original.referenceId} (${original.type})${original.amountInr !== undefined ? `, ₹${original.amountInr.toLocaleString("en-IN")}` : ""}. Original entry retained and marked reversed; reversal ${reversal.referenceId} posted.`,
    amountInr: original.amountInr,
  });
  logEntry({
    referenceId: reversal.referenceId,
    sessionId: original.referenceId,
    actor: "human",
    action: "ledger_reversal_posted",
    flow: "ledger",
    detail: `Reversal entry posted: ${reversal.referenceId} reverses ${original.referenceId} (${original.type})${reversal.amountInr !== undefined ? `, ₹${reversal.amountInr.toLocaleString("en-IN")}` : ""}.`,
    amountInr: reversal.amountInr,
  });

  return reversal;
}

export function undoEntry(
  referenceId: string
):
  | { ok: true; original: LedgerEntry; reversal: LedgerEntry }
  | { ok: false; reason: string } {
  load();
  const original = entries.find((e) => e.referenceId === referenceId);
  if (!original) {
    return { ok: false, reason: `No ledger entry found for referenceId ${referenceId}.` };
  }
  if (original.type === "reversal") return { ok: false, reason: REVERSAL_REFUSED(referenceId) };
  if (original.status === "reversed") {
    return { ok: false, reason: `Ledger entry ${referenceId} is already reversed.` };
  }

  const reversal = reverseOne(original);
  persist();
  return { ok: true, original, reversal };
}

/** Reverse every still-posted entry sharing one referenceId — the undo
 *  for a full-cycle approval, whose three ledger entries (payment hold,
 *  vendor email, renewal log) all carry the chain's referenceId. */
export function undoAll(
  referenceId: string
):
  | { ok: true; originals: LedgerEntry[]; reversals: LedgerEntry[] }
  | { ok: false; reason: string } {
  load();
  // A reversal is itself "posted"; undoing it would post another reversal forever.
  if (entries.some((e) => e.referenceId === referenceId && e.type === "reversal")) {
    return { ok: false, reason: REVERSAL_REFUSED(referenceId) };
  }
  const posted = entries.filter((e) => e.referenceId === referenceId && e.status === "posted");
  if (posted.length === 0) {
    const any = entries.find((e) => e.referenceId === referenceId);
    return {
      ok: false,
      reason: any
        ? `Ledger entries for ${referenceId} are already reversed.`
        : `No ledger entry found for referenceId ${referenceId}.`,
    };
  }
  const reversals = posted.map(reverseOne);
  persist();
  return { ok: true, originals: posted, reversals };
}

export function listEntries(): LedgerEntry[] {
  load();
  return [...entries].reverse();
}

export function getEntryByKey(key: string): LedgerEntry | undefined {
  load();
  return entries.find((e) => e.idempotencyKey === key);
}
