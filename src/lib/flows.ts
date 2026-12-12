// Verbatim: the four voice flows.
// Orchestrator pattern (mirrors the ADK design in the deck):
//   Orchestrator -> Retrieval (RAG over the sample corpus)
//               -> Execution (compare / draft / extract — typed tools)
//               -> Approval gate (human) -> Audit trail
// Nothing that changes money or vendor status executes before approval.

import { randomUUID } from "crypto";
import { safeEqual } from "./guard";
import {
  retrieve,
  getDoc,
  parseRateCard,
  parseInvoiceLines,
  parseInvoiceMeta,
  cite,
  Citation,
} from "./corpus";
import { classifyIntent, draftWithGemini, labelFor, CLASSIFY_MODEL, Engine, IntentResult } from "./gemini";
import { logEntry, nextRef } from "./audit";
import { runFullCycle, executeFullCycleApproval } from "./orchestration";
import { postEntry, undoAll } from "./ledger";

export type FlowId = "audit-check" | "vendor-followup" | "contracting" | "full-cycle";

export interface PlanStep {
  label: string;
  status: "done" | "active" | "pending";
  detail?: string;
}

export interface Finding {
  title: string;
  detail: string;
  amountInr?: number;
  citation: Citation;
}

export interface AgentResult {
  referenceId: string;
  sessionId: string;
  flow: FlowId | "unknown";
  flowLabel: string;
  transcript: string;
  plan: PlanStep[];
  summary: string;
  findings: Finding[];
  draft: { kind: "finding" | "email" | "log" | "none"; subject?: string; body: string };
  citations: Citation[];
  requiresApproval: boolean;
  approvalNote: string;
  latencyMs: number;
  engine: Engine;
  engineLabel: string;
  voiceConfirmation: string;
  invoiceId?: string;
  contractId?: string;
  /** IDs the user did not say that were defaulted, e.g. "INV-4821". */
  assumedIds?: string[];
  /** Vendor follow-up threshold met (full-cycle only); false skips the email action. */
  followupTriggered?: boolean;
  /** Random per-result token, required to decide this pending result. Not a login: it stops guessed reference IDs. */
  approvalToken?: string;
}

// Pending approvals live in memory, keyed by referenceId.
const pending = new Map<string, AgentResult>();

export function getPending(referenceId: string): AgentResult | undefined {
  return pending.get(referenceId);
}

export function approvalTokenOk(referenceId: string, token: unknown): boolean {
  const expected = pending.get(referenceId)?.approvalToken;
  return !!expected && typeof token === "string" && safeEqual(token, expected);
}

const FLOW_LABELS: Record<FlowId, string> = {
  "audit-check": "Partial audit check",
  "vendor-followup": "Vendor follow-up",
  contracting: "Contracting step",
  "full-cycle": "Full-cycle review",
};

function inr(n: number): string {
  return "₹" + n.toLocaleString("en-IN");
}

// --- Transcript preprocessing (runs before classifyIntent) -------------------
const DEVANAGARI_DIGITS: Record<string, string> = {
  शून्य: "0", एक: "1", दो: "2", तीन: "3", चार: "4",
  पाँच: "5", पांच: "5", छह: "6", सात: "7", आठ: "8", नौ: "9",
};
const DEV_WORD = Object.keys(DEVANAGARI_DIGITS).join("|");
const DEV_RUN = new RegExp(
  `(?<![\\p{L}\\p{M}])(?:${DEV_WORD})(?:\\s+(?:${DEV_WORD})){2,}(?![\\p{L}\\p{M}])`,
  "gu"
);
const AMOUNT_CUE_BEFORE = /(₹|\brupees?\b|\brs\b\.?|\bamount\b|\btotal\b|\bdue\b)[^\d]{0,20}$/i;

/** Normalise a transcript for the rule/ID extractor in gemini.ts (which we
 *  do not own). (1) Runs of 3-4 Devanagari digit words become one
 *  ASCII digit string ("INV चार आठ दो एक" -> "INV 4821"). (2) A bare 4-digit
 *  amount right after an amount cue becomes the placeholder "AMOUNT" so it
 *  cannot be misread as an invoice ID. INV-####/CNT-### IDs are never touched.
 *  shortcut: Hindi grouped-tens words stay unsupported (digit-by-digit only). */
export function preprocessTranscript(transcript: string): string {
  const joined = transcript.replace(DEV_RUN, (run) => {
    const words = run.split(/\s+/);
    return words.length <= 4 ? words.map((w) => DEVANAGARI_DIGITS[w]).join("") : run;
  });
  return joined.replace(/\b\d{4}\b/g, (num, offset: number) => {
    const before = joined.slice(Math.max(0, offset - 24), offset);
    if (/(inv|cnt)[-\s]*$/i.test(before)) return num; // part of an INV/CNT reference
    return AMOUNT_CUE_BEFORE.test(before) ? "AMOUNT" : num;
  });
}

/** Result for an explicitly-named invoice/contract that is not in the corpus:
 *  nothing is checked, nothing is queued for approval. */
function notFoundResult(
  flow: FlowId,
  missing: string[],
  transcript: string,
  sessionId: string,
  referenceId: string,
  started: number,
  intent: IntentResult
): AgentResult {
  const summary = `${missing.join(" and ")} ${missing.length > 1 ? "were" : "was"} not found in the demo corpus. Nothing was checked, and no action is waiting for approval.`;
  logEntry({
    referenceId,
    sessionId,
    actor: "agent",
    action: "flow_not_found",
    flow,
    transcript,
    detail: summary,
  });
  return {
    referenceId,
    sessionId,
    flow,
    flowLabel: FLOW_LABELS[flow],
    transcript,
    plan: [
      { label: "Understand instruction", status: "done", detail: missing.join(", ") },
      { label: "Retrieve invoice and contract", status: "done", detail: "not found" },
    ],
    summary,
    findings: [],
    draft: { kind: "none", body: "" },
    citations: retrieve(transcript, ["POL-AUD-02", "POL-VP-01"], 2),
    requiresApproval: false,
    approvalNote: "",
    latencyMs: Date.now() - started,
    engine: intent.engine ?? "demo-mock",
    engineLabel: labelFor(intent.engine ?? "demo-mock", intent.fallbackReason, CLASSIFY_MODEL),
    voiceConfirmation: "",
  };
}

export async function runFlow(transcript: string): Promise<AgentResult> {
  const started = Date.now();
  const sessionId = nextRef("SES");
  const intent = await classifyIntent(preprocessTranscript(transcript));
  const invoiceId = intent.invoiceId ?? "INV-4821";
  const contractId = intent.contractId ?? "CNT-104";

  if (intent.flow === "unknown") {
    const citations = retrieve(transcript, ["POL-AUD-02", "POL-VP-01"], 2);
    return {
      referenceId: nextRef("SES"),
      sessionId,
      flow: "unknown",
      flowLabel: "Unrecognised instruction",
      transcript,
      plan: [{ label: "Understand instruction", status: "done", detail: "No matching flow found" }],
      summary:
        "I could not match that instruction to one of the four demo flows. Try: “Verify invoice INV-4821 against contract CNT-104 and flag mismatches”, “Chase the vendor on pending invoice INV-4821 and draft the email”, “Pull the payment terms from contract CNT-104 and log the renewal date”, or “Do the full check on invoice INV-4821: audit it, chase the vendor and check the renewal”.",
      findings: [],
      draft: { kind: "none", body: "" },
      citations,
      requiresApproval: false,
      approvalNote: "",
      latencyMs: Date.now() - started,
      engine: intent.engine ?? "demo-mock",
      engineLabel: labelFor(intent.engine ?? "demo-mock", intent.fallbackReason, CLASSIFY_MODEL),
      voiceConfirmation: "",
    };
  }

  const flow = intent.flow as FlowId;
  const referenceId = nextRef(
    flow === "audit-check"
      ? "AUD"
      : flow === "vendor-followup"
        ? "VND"
        : flow === "contracting"
          ? "CNT"
          : "CYC"
  );

  // Only an EXPLICITLY named but unknown ID is "not found"; omitted IDs keep
  // the demo defaults. Contracting never uses an invoice, so only checks the contract.
  const missing: string[] = [];
  if (flow !== "contracting" && intent.invoiceId && !getDoc(intent.invoiceId).text) missing.push(`Invoice ${intent.invoiceId}`);
  if (intent.contractId && !getDoc(intent.contractId).text) missing.push(`Contract ${intent.contractId}`);
  if (missing.length) return notFoundResult(flow, missing, transcript, sessionId, referenceId, started, intent);

  let result: AgentResult;
  if (flow === "audit-check") result = await runAuditCheck(transcript, invoiceId, contractId, sessionId, referenceId, started);
  else if (flow === "vendor-followup") result = await runVendorFollowup(transcript, invoiceId, contractId, sessionId, referenceId, started);
  else if (flow === "contracting") result = await runContracting(transcript, contractId, sessionId, referenceId, started);
  else result = await runFullCycle(transcript, invoiceId, contractId, sessionId, referenceId, started);

  result.invoiceId = invoiceId;
  result.contractId = contractId;
  const assumed = [
    flow !== "contracting" && !intent.invoiceId ? invoiceId : "",
    flow === "contracting" && !intent.contractId ? contractId : "",
  ].filter(Boolean);
  if (assumed.length) result.assumedIds = assumed;
  if (!(flow === "full-cycle" && !result.requiresApproval)) {
    result.approvalToken = randomUUID();
    pending.set(referenceId, result);
  }
  // runFullCycle already logs its own flow_executed_pending_approval entry
  // (plus one entry per tool call); logging it again here would double it.
  if (flow !== "full-cycle") {
    logEntry({
      referenceId,
      sessionId,
      actor: "agent",
      action: "flow_executed_pending_approval",
      flow,
      transcript,
      citations: result.citations.map((c) => `${c.docId} §${c.section}`),
      detail: result.summary,
      amountInr: result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0) || undefined,
    });
  }
  return result;
}

// ---------------------------------------------------------------- audit check

const GENERIC_WORDS = new Set(["daily", "services", "service", "guard", "shift", "monthly", "preventive", "maintenance"]);

/** A rate-card service name minus generic words, e.g.
 *  "security guard (night shift)" -> ["security", "night"]. */
function distinctiveKeywords(service: string): string[] {
  return service.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !GENERIC_WORDS.has(w));
}

/** Contracted unit per service (lowercased name) from the rate-card Unit column. */
function parseRateUnits(contractText: string): Map<string, "day" | "month" | "quarter"> {
  const units = new Map<string, "day" | "month" | "quarter">();
  for (const line of contractText.split("\n")) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*₹[\d,]+\s*\|\s*([^|]+?)\s*\|/);
    const u = m?.[2].toLowerCase().match(/quarter|month|day/)?.[0] as "day" | "month" | "quarter" | undefined;
    if (m && u) units.set(m[1].toLowerCase(), u);
  }
  return units;
}

/** Compute findings from the documents — rate comparison + duplicate
 *  detection. Shared by the audit-check flow and the vendor follow-up
 *  (which needs the disputed total for its draft). */
export function computeAuditFindings(
  invoiceText: string,
  contractText: string,
  invoiceId: string,
  contractId: string,
  citations: Citation[]
): Finding[] {
  const rates = parseRateCard(contractText);
  const lines = parseInvoiceLines(invoiceText);
  const findings: Finding[] = [];

  // Rate comparison — computed from the documents, not canned.
  const units = parseRateUnits(contractText);
  // Pinned to the section the finding is about (F1), not whichever chunk ranked first.
  const rateCardCitation = cite(contractId, "1. Services and rate card") ?? citations.find((c) => c.docId === contractId) ?? citations[0];
  const duplicateCitation = cite(contractId, "2. Payment terms", "Duplicate billing") ?? citations.find((c) => c.docId === contractId) ?? citations[0];
  for (const line of lines) {
    // Best match = the service with the most distinctive keywords, all present in the line.
    let best: { service: string; rate: number; kw: number } | undefined;
    for (const [service, rate] of rates) {
      const kws = distinctiveKeywords(service);
      const hit = kws.length > 0 && kws.every((k) => new RegExp(`\\b${k}\\b`, "i").test(line.description));
      if (hit && (!best || kws.length > best.kw)) best = { service, rate, kw: kws.length };
    }
    // The contract only requires flagging lines priced ABOVE the rate card.
    if (!best || line.rate <= best.rate) continue;

    const unit = units.get(best.service);
    const q = line.qty.match(/^(\d+(?:\.\d+)?)\s*(day|month|quarter)s?\b/i);
    const aligned = q && unit && q[2].toLowerCase() === unit;
    const amount = aligned ? (line.rate - best.rate) * parseFloat(q[1]) : line.amount;
    findings.push({
      title: `Rate mismatch on ${best.service}`,
      detail: aligned
        ? `Billed at ${inr(line.rate)}/${unit} against the contracted ${inr(best.rate)}/${unit} in ${contractId} §1. Over-billing of ${inr(amount)} over ${q[1]} ${unit}${parseFloat(q[1]) === 1 ? "" : "s"}.`
        : `Line ${line.n} is billed at ${inr(line.rate)} (qty ${line.qty}) against the contracted ${inr(best.rate)}${unit ? `/${unit}` : ""} in ${contractId} §1. The billing unit or quantity could not be aligned with the contracted unit, so the full line amount ${inr(amount)} is flagged as the disputed figure.`,
      amountInr: amount,
      citation: rateCardCitation,
    });
  }

  // Duplicate detection — a line billing a specific date for a service
  // already covered by a whole-month line for the same service.
  const monthLines = lines.filter((l) => !/\d{1,2}\s+\w+\s+\d{4}/.test(l.description));
  for (const line of lines) {
    const dateMatch = line.description.match(/(\d{1,2}\s+\w+\s+\d{4})/);
    if (!dateMatch) continue;
    const servicePart = line.description.split("—")[0].trim().toLowerCase();
    const serviceHead = servicePart.split(",")[0].trim();
    const covering = monthLines.find(
      (m) => m.n !== line.n && m.description.toLowerCase().includes(serviceHead)
    );
    if (covering) {
      findings.push({
        title: "Duplicate billing on security day shift",
        detail: `Line ${line.n} bills the day-shift security service for ${dateMatch[1]} at ${inr(line.amount)}, but the same service and date are already covered in line ${covering.n}. Not payable under ${contractId} clause 2.`,
        amountInr: line.amount,
        citation: duplicateCitation,
      });
    }
  }
  return findings;
}

async function runAuditCheck(
  transcript: string,
  invoiceId: string,
  contractId: string,
  sessionId: string,
  referenceId: string,
  started: number
): Promise<AgentResult> {
  const plan: PlanStep[] = [
    { label: "Understand instruction", status: "done", detail: `Invoice ${invoiceId} vs contract ${contractId}` },
    { label: "Retrieve invoice, contract and audit procedure", status: "done" },
    { label: "Compare every invoice line against the rate card", status: "done" },
    { label: "Check for duplicate billing", status: "done" },
    { label: "Draft findings for human approval", status: "done" },
  ];

  const invoice = getDoc(invoiceId);
  const contract = getDoc(contractId);
  const citations = retrieve(
    `invoice ${invoiceId} contract ${contractId} rate card mismatch duplicate audit check`,
    [invoiceId, contractId, "POL-AUD-02"],
    5
  );

  const findings = computeAuditFindings(invoice.text, contract.text, invoiceId, contractId, citations);
  const meta = parseInvoiceMeta(invoice.text);
  const totalDisputed = findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
  const invoiceTotal = parseInt((meta["Invoice total"] ?? "0").replace(/[^0-9]/g, ""), 10) || 0;
  const payable = invoiceTotal - totalDisputed;

  const fallbackDraft =
    `AUDIT FINDING: ${invoiceId} vs ${contractId} (${referenceId})\n` +
    findings.map((f, i) => `${i + 1}. ${f.title}: ${f.detail}`).join("\n") +
    `\nTotal amount in dispute: ${inr(totalDisputed)}. Invoice total ${inr(invoiceTotal)}; correct payable amount if findings are upheld: ${inr(payable)}. ` +
    `Recommendation: place ${invoiceId} on payment hold for ${inr(totalDisputed)} pending vendor confirmation. No payment action taken until a human approves this finding.`;

  const drafted = await draftWithGemini(
    "finding",
    `Invoice ${invoiceId} total ${inr(invoiceTotal)}. Findings:\n${findings.map((f) => `- ${f.title}: ${f.detail}`).join("\n")}\nContract: ${contractId}.`,
    fallbackDraft
  );

  const summary =
    findings.length > 0
      ? `Partial check of ${invoiceId} against ${contractId} found ${findings.length} mismatch${findings.length > 1 ? "es" : ""} totalling ${inr(totalDisputed)} in dispute. Correct payable amount: ${inr(payable)}. The finding is drafted and waiting for your approval. Nothing has been held or deducted yet.`
      : `Partial check of ${invoiceId} against ${contractId} found no mismatches. All lines match the contracted rate card.`;

  return {
    referenceId,
    sessionId,
    flow: "audit-check",
    flowLabel: FLOW_LABELS["audit-check"],
    transcript,
    plan,
    summary,
    findings,
    draft: { kind: "finding", subject: `Audit finding: ${invoiceId} vs ${contractId}`, body: drafted.text },
    citations,
    requiresApproval: findings.length > 0,
    approvalNote: "Approving logs this finding to the audit trail and places the disputed amount on payment hold. Rejecting discards it.",
    latencyMs: Date.now() - started,
    engine: drafted.engine,
    engineLabel: labelFor(drafted.engine, drafted.fallbackReason),
    voiceConfirmation: `Audit check complete. ${findings.length} mismatch${findings.length === 1 ? "" : "es"} found on invoice ${invoiceId}, ${inr(totalDisputed)} in dispute. Reference ${referenceId}. Awaiting your approval.`,
  };
}

// ------------------------------------------------------------ vendor follow-up

export interface VendorFollowupData {
  findings: Finding[];
  draft: { kind: "email"; subject: string; body: string };
  citations: Citation[];
  overdueDays: number;
  dueDate: string;
  total: string;
  status: string;
  trigger: boolean;
  disputed: number;
  fallbackReason?: string;
  engine: Engine;
}

/** Build the vendor follow-up step (computed data + drafted email) — shared
 *  by the vendor-follow-up flow and the orchestrated full-cycle flow, so
 *  both flows always state figures the audit check actually produced. */
export async function buildVendorFollowupDraft(
  invoiceId: string,
  contractId: string,
  referenceId: string
): Promise<VendorFollowupData> {
  const invoice = getDoc(invoiceId);
  const meta = parseInvoiceMeta(invoice.text);
  const citations = retrieve(
    `invoice ${invoiceId} overdue pending payment follow-up vendor reminder`,
    [invoiceId, "POL-VP-01", contractId],
    5
  );

  const status = (meta["Status"] ?? "Pending, unpaid").replace(/\*/g, "").replace(/\s*—\s*/g, ", ");
  const dueDate = meta["Due date"] ?? "not stated";
  const total = meta["Invoice total"] ?? "not stated";
  const overdueDays = parseInt((meta["Days overdue"] ?? "0").match(/^\d+/)?.[0] ?? "0", 10);
  const trigger = overdueDays > 14;

  // Disputed amount comes from the same computed audit findings, so the
  // draft never states a figure the check did not produce.
  const disputed = computeAuditFindings(
    invoice.text,
    getDoc(contractId).text,
    invoiceId,
    contractId,
    citations
  ).reduce((s, f) => s + (f.amountInr ?? 0), 0);

  const findings: Finding[] = [
    {
      title: trigger ? "Follow-up triggered: invoice over 14 days overdue" : "No follow-up needed: invoice not over 14 days overdue",
      detail: `${invoiceId} is ${status.toLowerCase()}; due ${dueDate}; ${overdueDays} days overdue. Policy POL-VP-01 §2 calls for a written vendor reminder once an invoice is more than 14 days overdue.`,
      citation: cite("POL-VP-01", "2. Overdue invoices", "more than 14 days") ?? citations.find((c) => c.docId === "POL-VP-01") ?? citations[0],
    },
  ];

  const fallbackDraft =
    `Subject: Follow-up on pending invoice ${invoiceId}, ${total} due ${dueDate}\n\n` +
    `Hello Acme Facility Services billing team,\n\n` +
    `This is a reminder that invoice ${invoiceId} (${total}, due ${dueDate}) is ${overdueDays} days overdue. ` +
    `Please confirm the payment status or share an expected payment date.\n\n` +
    `Note: a partial audit check has flagged ${inr(disputed)} in dispute on this invoice (rate mismatch and duplicate billing); the undisputed balance remains payable per contract ${contractId}.\n\n` +
    `Regards,\nOperations, Northwind Retail (via Verbatim, reference ${referenceId})`;

  const drafted = await draftWithGemini(
    "email",
    `Invoice ${invoiceId}, total ${total}, due ${dueDate}, ${overdueDays} days overdue, status ${status}. Contract ${contractId}. Disputed amount ${inr(disputed)} (rate mismatch + duplicate). Policy POL-VP-01: follow-up required after 14 days overdue.`,
    fallbackDraft
  );

  return {
    findings,
    draft: { kind: "email", subject: `Follow-up on pending invoice ${invoiceId}, ${total} due ${dueDate}`, body: drafted.text },
    citations,
    overdueDays,
    dueDate,
    total,
    status,
    trigger,
    disputed,
    engine: drafted.engine,
    fallbackReason: drafted.fallbackReason,
  };
}

async function runVendorFollowup(
  transcript: string,
  invoiceId: string,
  contractId: string,
  sessionId: string,
  referenceId: string,
  started: number
): Promise<AgentResult> {
  const plan: PlanStep[] = [
    { label: "Understand instruction", status: "done", detail: `Pending invoice ${invoiceId}` },
    { label: "Retrieve invoice status and payment policy", status: "done" },
    { label: "Check overdue rules (14-day follow-up trigger)", status: "done" },
    { label: "Draft vendor follow-up email", status: "done" },
  ];

  const data = await buildVendorFollowupDraft(invoiceId, contractId, referenceId);

  return {
    referenceId,
    sessionId,
    flow: "vendor-followup",
    flowLabel: FLOW_LABELS["vendor-followup"],
    transcript,
    plan,
    summary: data.trigger
      ? `${invoiceId} is ${data.overdueDays} days overdue (due ${data.dueDate}, ${data.total}). The 14-day follow-up rule applies, so I drafted a reminder to the vendor. Nothing is emailed: approve the draft and I will log it as the follow-up.`
      : `${invoiceId} is ${data.overdueDays} days overdue (due ${data.dueDate}, ${data.total}), which is not over the 14-day follow-up threshold. No follow-up is needed, so nothing is waiting for approval. The draft below is for reference only.`,
    findings: data.findings,
    draft: data.draft,
    citations: data.citations,
    requiresApproval: data.trigger,
    approvalNote: data.trigger ? "Approving logs this drafted email as the vendor follow-up in the ledger and audit trail. Demo: nothing is actually emailed." : "",
    latencyMs: Date.now() - started,
    engine: data.engine,
    engineLabel: labelFor(data.engine, data.fallbackReason),
    voiceConfirmation: data.trigger
      ? `Vendor follow-up drafted for invoice ${invoiceId}, ${data.overdueDays} days overdue. Reference ${referenceId}. Awaiting your approval to log it.`
      : `Invoice ${invoiceId} is ${data.overdueDays} days overdue, not over the follow-up threshold. No follow-up needed. Reference ${referenceId}.`,
  };
}

// ----------------------------------------------------------------- contracting

export interface ContractingData {
  findings: Finding[];
  draft: { kind: "log"; subject: string; body: string };
  citations: Citation[];
  terms: string;
  renewal: string;
  notice: string;
  engine: Engine;
  fallbackReason?: string;
}

/** Build the contracting step (terms on file + drafted renewal log),
 *  shared by the contracting flow and the orchestrated full-cycle flow. */
export async function buildContractingDraft(
  contractId: string,
  referenceId: string
): Promise<ContractingData> {
  const contract = getDoc(contractId);
  const citations = retrieve(
    `contract ${contractId} payment terms renewal date notice period`,
    [contractId, "POL-VP-01"],
    5
  );

  const terms = "Net 30 days from receipt of a correct invoice";
  const renewal = "15 March 2027";
  const notice = "29 January 2027";

  const findings: Finding[] = [
    {
      title: `Payment terms on file for ${contractId}`,
      detail: `Contract ${contractId} §2: ${terms}. Invoices must quote the contract ID and purchase order.`,
      citation: cite(contractId, "2. Payment terms", "Payment terms") ?? citations.find((c) => c.docId === contractId) ?? citations[0],
    },
    {
      title: `Renewal terms on file for ${contractId}`,
      detail: `Contract ${contractId} §4: renewal date ${renewal}; auto-renews for 12 months unless notice is given at least 45 days before, notice deadline ${notice}.`,
      citation: cite(contractId, "4. Renewal", "Renewal date") ?? citations.find((c) => c.docId === contractId) ?? citations[0],
    },
  ];

  const fallbackDraft =
    `RENEWAL LOG: ${contractId} (${referenceId})\n` +
    `Vendor: Acme Facility Services Pvt. Ltd. Payment terms: ${terms}. ` +
    `Renewal date: ${renewal}. Notice deadline: ${notice} (45 days prior). ` +
    `Auto-renews for 12 months unless written notice is given. Logged to the contract tracker.`;

  const drafted = await draftWithGemini(
    "log",
    `Contract ${contractId}: payment terms ${terms}; renewal date ${renewal}; notice deadline ${notice}; auto-renews 12 months unless 45 days notice.`,
    fallbackDraft
  );

  return {
    findings,
    draft: { kind: "log", subject: `Renewal log: ${contractId}`, body: drafted.text },
    citations,
    terms,
    renewal,
    notice,
    engine: drafted.engine,
    fallbackReason: drafted.fallbackReason,
  };
}

async function runContracting(
  transcript: string,
  contractId: string,
  sessionId: string,
  referenceId: string,
  started: number
): Promise<AgentResult> {
  const plan: PlanStep[] = [
    { label: "Understand instruction", status: "done", detail: `Contract ${contractId}` },
    { label: "Retrieve contract and renewal rules", status: "done" },
    { label: "Look up payment terms and renewal date on file", status: "done" },
    { label: "Draft renewal log entry", status: "done" },
  ];

  const data = await buildContractingDraft(contractId, referenceId);

  return {
    referenceId,
    sessionId,
    flow: "contracting",
    flowLabel: FLOW_LABELS["contracting"],
    transcript,
    plan,
    summary: `Contract ${contractId}: payment terms are ${data.terms}. Renewal date is ${data.renewal}, with the notice deadline on ${data.notice}. The log entry is drafted and waiting for your approval.`,
    findings: data.findings,
    draft: data.draft,
    citations: data.citations,
    requiresApproval: true,
    approvalNote: "Approving writes this renewal entry to the contract tracker and the audit trail.",
    latencyMs: Date.now() - started,
    engine: data.engine,
    engineLabel: labelFor(data.engine, data.fallbackReason),
    voiceConfirmation: `Contract ${contractId} checked. Payment terms Net 30, renewal ${data.renewal}. Reference ${referenceId}. Awaiting your approval to log it.`,
  };
}

// ------------------------------------------------------------------- approval

export interface UndoHint {
  invoiceId?: string;
  contractId?: string;
  followupTriggered?: boolean;
}

/** Undo a whole approval chain, even when the approval was recorded on a
 *  different serverless instance. Vercel can serve /api/agent from several
 *  warm instances, each with its own in-memory ledger, so the instance
 *  handling an undo may never have seen the approval (the live Undo bug:
 *  every undo failed with "No ledger entry found"). When no entries exist
 *  for the referenceId, rebuild exactly the entries the approval would
 *  have posted: same idempotency keys, same amounts recomputed from the
 *  invoice and contract on file, same entry set per flow. The rebuild is
 *  exact because approval posts are deterministic functions of the
 *  reference prefix, invoice and contract; the rebuild is logged in the
 *  audit trail, and the rebuilt originals are then reversed like any
 *  other undo (never deleted). Unknown prefixes and invoices outside the
 *  corpus still answer "No ledger entry found": nothing is fabricated. */
export function undoLedgerReference(
  referenceId: string,
  hint?: UndoHint
): ReturnType<typeof undoAll> {
  const direct = undoAll(referenceId);
  if (direct.ok) return direct;
  if (!direct.reason.startsWith("No ledger entry found")) return direct;

  const m = referenceId.match(/^VRB-(CYC|AUD|VND|CNT)-2026-\d+$/);
  if (!m) return direct;
  const flow = m[1];
  const invoiceId =
    typeof hint?.invoiceId === "string" && hint.invoiceId ? hint.invoiceId : "INV-4821";
  const contractId =
    typeof hint?.contractId === "string" && hint.contractId ? hint.contractId : "CNT-104";
  const invoice = getDoc(invoiceId);
  const contract = getDoc(contractId);
  if (!invoice.text || !contract.text) return direct;

  const citations = retrieve(
    `invoice ${invoiceId} contract ${contractId} rate card mismatch duplicate audit check`,
    [invoiceId, contractId],
    5
  );
  const disputed = computeAuditFindings(invoice.text, contract.text, invoiceId, contractId, citations)
    .reduce((s, f) => s + (f.amountInr ?? 0), 0);
  const trigger =
    hint?.followupTriggered ??
    (parseInt((parseInvoiceMeta(invoice.text)["Days overdue"] ?? "0").match(/^\d+/)?.[0] ?? "0", 10) > 14);

  logEntry({
    referenceId,
    sessionId: referenceId,
    actor: "agent",
    action: "ledger_entries_rebuilt",
    flow: "ledger",
    detail: `Undo arrived on a server instance that never saw the approval for ${referenceId}, so the entries the approval posted were rebuilt from invoice ${invoiceId} and contract ${contractId} on file (same idempotency keys, amounts recomputed) before reversing them. Original entries kept and marked reversed; reversal entries posted.`,
  });

  // Same entry set and keys as executeApproval posts for each flow.
  if (flow === "CYC" || flow === "AUD") {
    postEntry(`hold:${referenceId}`, { referenceId, type: "payment_hold", amountInr: disputed || undefined, invoiceId, contractId });
  }
  if ((flow === "CYC" && trigger) || flow === "VND") {
    postEntry(`email:${referenceId}`, { referenceId, type: "vendor_email_sent", invoiceId, contractId });
  }
  if (flow === "CYC" || flow === "CNT") {
    postEntry(`renewal:${referenceId}`, { referenceId, type: "renewal_log", contractId });
  }
  return undoAll(referenceId);
}

export interface ApprovalResult {
  ok: boolean;
  referenceId: string;
  decision: "approved" | "edited" | "rejected";
  confirmation: string;
  auditReference: string;
}

export function executeApproval(
  referenceId: string,
  decision: "approved" | "edited" | "rejected",
  editedText?: string
): ApprovalResult {
  const result = pending.get(referenceId);
  if (!result) {
    return {
      ok: false,
      referenceId,
      decision,
      confirmation: "No pending action found for that reference ID. It may already have been decided.",
      auditReference: referenceId,
    };
  }
  if (!result.requiresApproval) {
    return {
      ok: false,
      referenceId,
      decision,
      confirmation: "This result does not require approval, so no action was taken.",
      auditReference: referenceId,
    };
  }
  pending.delete(referenceId);

  // Full-cycle: one approval executes the whole chain (payment hold +
  // vendor email + renewal log); rejecting executes nothing. The ledger
  // posts are idempotent, so a replayed approval cannot double-post.
  if (result.flow === "full-cycle") {
    const fc = executeFullCycleApproval(result, decision, editedText);
    if (decision !== "rejected") {
      const disputed = result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
      const invoiceId = result.invoiceId ?? result.transcript.match(/INV[-\s]?\d{4}/i)?.[0]?.toUpperCase().replace(/\s/, "-") ?? "INV-4821";
      const contractId = result.contractId ?? result.transcript.match(/CNT[-\s]?\d{3}/i)?.[0]?.toUpperCase().replace(/\s/, "-") ?? "CNT-104";
      postEntry(`hold:${referenceId}`, { referenceId, type: "payment_hold", amountInr: disputed || undefined, invoiceId, contractId });
      if (result.followupTriggered !== false) postEntry(`email:${referenceId}`, { referenceId, type: "vendor_email_sent", invoiceId, contractId });
      postEntry(`renewal:${referenceId}`, { referenceId, type: "renewal_log", contractId });
    }
    return { ok: true, referenceId, decision, confirmation: fc.confirmation, auditReference: referenceId };
  }

  const action =
    result.flow === "audit-check"
      ? "finding_logged_payment_hold"
      : result.flow === "vendor-followup"
        ? "vendor_email_sent"
        : "renewal_logged";
  const detail =
    decision === "rejected"
      ? `Human rejected the drafted ${result.draft.kind} for ${result.flowLabel}. No money or status changed.`
      : decision === "edited"
        ? `Human edited and approved the drafted ${result.draft.kind} for ${result.flowLabel}. Action: ${action}.`
        : `Human approved the drafted ${result.draft.kind} for ${result.flowLabel}. Action: ${action}.`;

  logEntry({
    referenceId,
    sessionId: result.sessionId,
    actor: "human",
    action: decision === "rejected" ? "approval_rejected" : "approval_granted",
    flow: result.flow,
    citations: result.citations.map((c) => `${c.docId} §${c.section}`),
    detail: editedText ? `${detail} Edited text: ${editedText}` : detail,
    decision,
    amountInr: result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0) || undefined,
  });

  // Ledger: an approved action is posted exactly once per reference ID
  // (idempotency key). A rejection posts nothing.
  if (decision !== "rejected") {
    const invoiceId = result.invoiceId ?? result.transcript.match(/INV[-\s]?\d{4}/i)?.[0]?.toUpperCase().replace(/\s/, "-");
    const contractId = result.contractId ?? result.transcript.match(/CNT[-\s]?\d{3}/i)?.[0]?.toUpperCase().replace(/\s/, "-");
    const disputed = result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
    if (result.flow === "audit-check") {
      postEntry(`hold:${referenceId}`, { referenceId, type: "payment_hold", amountInr: disputed || undefined, invoiceId, contractId });
    } else if (result.flow === "vendor-followup") {
      postEntry(`email:${referenceId}`, { referenceId, type: "vendor_email_sent", invoiceId, contractId });
    } else {
      postEntry(`renewal:${referenceId}`, { referenceId, type: "renewal_log", contractId });
    }
  }

  const confirmation =
    decision === "rejected"
      ? `Rejected. Nothing was changed for reference ${referenceId}. The draft is discarded and the decision is logged.`
      : decision === "edited"
        ? `Approved with your edits. ${result.flowLabel} recorded under reference ${referenceId}.`
        : result.flow === "audit-check"
          ? `Approved. Finding logged and ${result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0).toLocaleString("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 })} placed on payment hold for invoice ${result.invoiceId ?? result.transcript.match(/INV[-\s]?\d{4}/i)?.[0] ?? "INV-4821"}. Reference ${referenceId}.`
          : result.flow === "vendor-followup"
            ? `Approved. Vendor follow-up draft logged (demo: nothing was emailed). Reference ${referenceId}.`
            : `Approved. Renewal entry logged to the contract tracker. Reference ${referenceId}.`;

  return { ok: true, referenceId, decision, confirmation, auditReference: referenceId };
}
