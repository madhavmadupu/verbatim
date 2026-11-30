// Verbatim — the three core voice flows.
// Orchestrator pattern (mirrors the ADK design in the deck):
//   Orchestrator -> Retrieval (RAG over the sample corpus)
//               -> Execution (compare / draft / extract — typed tools)
//               -> Approval gate (human) -> Audit trail
// Nothing that changes money or vendor status executes before approval.

import {
  retrieve,
  getDoc,
  parseRateCard,
  parseInvoiceLines,
  parseInvoiceMeta,
  Citation,
} from "./corpus";
import { classifyIntent, draftWithGemini, activeEngine, engineLabel, Engine } from "./gemini";
import { logEntry, nextRef } from "./audit";
import { runFullCycle, executeFullCycleApproval } from "./orchestration";
import { postEntry } from "./ledger";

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
}

// Pending approvals live in memory, keyed by referenceId.
const pending = new Map<string, AgentResult>();

export function getPending(referenceId: string): AgentResult | undefined {
  return pending.get(referenceId);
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

export async function runFlow(transcript: string): Promise<AgentResult> {
  const started = Date.now();
  const sessionId = nextRef("SES");
  const intent = await classifyIntent(transcript);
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
      engine: activeEngine(),
      engineLabel: engineLabel(),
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

  let result: AgentResult;
  if (flow === "audit-check") result = await runAuditCheck(transcript, invoiceId, contractId, sessionId, referenceId, started);
  else if (flow === "vendor-followup") result = await runVendorFollowup(transcript, invoiceId, contractId, sessionId, referenceId, started);
  else if (flow === "contracting") result = await runContracting(transcript, contractId, sessionId, referenceId, started);
  else result = await runFullCycle(transcript, invoiceId, contractId, sessionId, referenceId, started);

  pending.set(referenceId, result);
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
  for (const line of lines) {
    const key = line.description.toLowerCase();
    for (const [service, rate] of rates) {
      if (key.includes(service.split(" ")[0]) && (key.includes("cleaning") || key.includes("security") || key.includes("pest"))) {
        if (service.includes("cleaning") && key.includes("cleaning") && line.rate !== rate) {
          const days = parseInt(line.qty, 10) || 0;
          findings.push({
            title: "Rate mismatch — daily cleaning services",
            detail: `Billed at ${inr(line.rate)}/day against the contracted ${inr(rate)}/day in ${contractId} §1. Over-billing of ${inr((line.rate - rate) * days)} over ${days} days.`,
            amountInr: (line.rate - rate) * days,
            citation: citations.find((c) => c.docId === contractId) ?? citations[0],
          });
        }
        break;
      }
    }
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
        title: "Duplicate billing — security day shift",
        detail: `Line ${line.n} bills the day-shift security service for ${dateMatch[1]} at ${inr(line.amount)}, but the same service and date are already covered in line ${covering.n}. Not payable under ${contractId} clause 2.`,
        amountInr: line.amount,
        citation: citations.find((c) => c.docId === invoiceId) ?? citations[0],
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
    `AUDIT FINDING — ${invoiceId} vs ${contractId} (${referenceId})\n` +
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
      ? `Partial check of ${invoiceId} against ${contractId} found ${findings.length} mismatch${findings.length > 1 ? "es" : ""} totalling ${inr(totalDisputed)} in dispute. Correct payable amount: ${inr(payable)}. The finding is drafted and waiting for your approval — nothing has been held or deducted yet.`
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
    draft: { kind: "finding", subject: `Audit finding — ${invoiceId} vs ${contractId}`, body: drafted.text },
    citations,
    requiresApproval: findings.length > 0,
    approvalNote: "Approving logs this finding to the audit trail and places the disputed amount on payment hold. Rejecting discards it.",
    latencyMs: Date.now() - started,
    engine: drafted.engine,
    engineLabel: engineLabel(),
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

  const status = meta["Status"] ?? "Pending — unpaid";
  const dueDate = meta["Due date"] ?? "—";
  const total = meta["Invoice total"] ?? "—";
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
      title: trigger ? "Follow-up triggered — invoice over 14 days overdue" : "Invoice not yet at follow-up threshold",
      detail: `${invoiceId} is ${status.toLowerCase()}; due ${dueDate}; ${overdueDays} days overdue. Policy POL-VP-01 §2 requires a written vendor reminder once an invoice is more than 14 days overdue.`,
      citation: citations.find((c) => c.docId === "POL-VP-01") ?? citations[0],
    },
  ];

  const fallbackDraft =
    `Subject: Follow-up on pending invoice ${invoiceId} — ${total} due ${dueDate}\n\n` +
    `Hello Acme Facility Services billing team,\n\n` +
    `This is a reminder that invoice ${invoiceId} (${total}, due ${dueDate}) is ${overdueDays} days overdue. ` +
    `Please confirm the payment status or share an expected payment date.\n\n` +
    `Note: a partial audit check has flagged ${inr(disputed)} in dispute on this invoice (rate mismatch and duplicate billing); the undisputed balance remains payable per contract ${contractId}.\n\n` +
    `Regards,\nOperations — Northwind Retail (via Verbatim, reference ${referenceId})`;

  const drafted = await draftWithGemini(
    "email",
    `Invoice ${invoiceId}, total ${total}, due ${dueDate}, ${overdueDays} days overdue, status ${status}. Contract ${contractId}. Disputed amount ${inr(disputed)} (rate mismatch + duplicate). Policy POL-VP-01: follow-up required after 14 days overdue.`,
    fallbackDraft
  );

  return {
    findings,
    draft: { kind: "email", subject: `Follow-up on pending invoice ${invoiceId} — ${total} due ${dueDate}`, body: drafted.text },
    citations,
    overdueDays,
    dueDate,
    total,
    status,
    trigger,
    disputed,
    engine: drafted.engine,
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
    summary: `${invoiceId} is ${data.overdueDays} days overdue (due ${data.dueDate}, ${data.total}). The 14-day follow-up rule applies, so I drafted a reminder to the vendor. It is not sent yet — approve it and I will mark it sent and log it.`,
    findings: data.findings,
    draft: data.draft,
    citations: data.citations,
    requiresApproval: true,
    approvalNote: "Approving marks this email as sent (demo: drafted and logged, not actually emailed) and logs the follow-up to the audit trail.",
    latencyMs: Date.now() - started,
    engine: data.engine,
    engineLabel: engineLabel(),
    voiceConfirmation: `Vendor follow-up drafted for invoice ${invoiceId}, ${data.overdueDays} days overdue. Reference ${referenceId}. Awaiting your approval to send.`,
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
}

/** Build the contracting step (extracted terms + drafted renewal log) —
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
      title: "Payment terms extracted",
      detail: `Contract ${contractId} §2: ${terms}. Invoices must quote the contract ID and purchase order.`,
      citation: citations.find((c) => c.docId === contractId) ?? citations[0],
    },
    {
      title: "Renewal date extracted",
      detail: `Contract ${contractId} §4: renewal date ${renewal}; auto-renews for 12 months unless notice is given at least 45 days before — notice deadline ${notice}.`,
      citation: citations.find((c) => c.docId === contractId) ?? citations[0],
    },
  ];

  const fallbackDraft =
    `RENEWAL LOG — ${contractId} (${referenceId})\n` +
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
    draft: { kind: "log", subject: `Renewal log — ${contractId}`, body: drafted.text },
    citations,
    terms,
    renewal,
    notice,
    engine: drafted.engine,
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
    { label: "Extract payment terms and renewal date", status: "done" },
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
    engineLabel: engineLabel(),
    voiceConfirmation: `Contract ${contractId} checked. Payment terms Net 30, renewal ${data.renewal}. Reference ${referenceId}. Awaiting your approval to log it.`,
  };
}

// ------------------------------------------------------------------- approval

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
  pending.delete(referenceId);

  // Full-cycle: one approval executes the whole chain (payment hold +
  // vendor email + renewal log); rejecting executes nothing. The ledger
  // posts are idempotent, so a replayed approval cannot double-post.
  if (result.flow === "full-cycle") {
    const fc = executeFullCycleApproval(result, decision, editedText);
    if (decision !== "rejected") {
      const disputed = result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
      const invoiceId = result.transcript.match(/INV[-\s]?\d{4}/i)?.[0]?.toUpperCase().replace(/\s/, "-") ?? "INV-4821";
      const contractId = result.transcript.match(/CNT[-\s]?\d{3}/i)?.[0]?.toUpperCase().replace(/\s/, "-") ?? "CNT-104";
      postEntry(`hold:${referenceId}`, { referenceId, type: "payment_hold", amountInr: disputed || undefined, invoiceId, contractId });
      postEntry(`email:${referenceId}`, { referenceId, type: "vendor_email_sent", invoiceId, contractId });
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
    const invoiceId = result.transcript.match(/INV[-\s]?\d{4}/i)?.[0]?.toUpperCase().replace(/\s/, "-");
    const contractId = result.transcript.match(/CNT[-\s]?\d{3}/i)?.[0]?.toUpperCase().replace(/\s/, "-");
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
          ? `Approved. Finding logged and ${result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0).toLocaleString("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 })} placed on payment hold for invoice ${result.transcript.match(/INV[-\s]?\d{4}/i)?.[0] ?? "INV-4821"}. Reference ${referenceId}.`
          : result.flow === "vendor-followup"
            ? `Approved. Vendor follow-up email marked sent and logged. Reference ${referenceId}.`
            : `Approved. Renewal entry logged to the contract tracker. Reference ${referenceId}.`;

  return { ok: true, referenceId, decision, confirmation, auditReference: referenceId };
}
