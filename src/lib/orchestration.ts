// Verbatim — orchestrated full-cycle flow (workstream 3).
// One spoken command chains the three core tools in a single flow:
//   (1) audit check on the invoice vs the contract (rate comparison +
//       duplicate detection), (2) vendor follow-up email draft,
//   (3) contract renewal check.
// Nothing executes before one human approval: approving executes the
// whole chain (payment hold + vendor email + renewal log); rejecting
// executes nothing. Reuses the coordinator's helpers from flows.ts;
// this module adds no new figures — every amount comes from the
// documents via computeAuditFindings / buildVendorFollowupDraft /
// buildContractingDraft.

import { getDoc, retrieve, parseInvoiceMeta, Citation } from "./corpus";
import { logEntry } from "./audit";
import { engineLabel } from "./gemini";
import {
  computeAuditFindings,
  buildVendorFollowupDraft,
  buildContractingDraft,
  AgentResult,
  Finding,
  PlanStep,
} from "./flows";

export const FULL_CYCLE_FLOW = "full-cycle" as AgentResult["flow"];

function inr(n: number): string {
  return "₹" + n.toLocaleString("en-IN");
}

/** Dedupe citations by docId + section, preserving first-seen order. */
function dedupeCitations(citations: Citation[]): Citation[] {
  const seen = new Set<string>();
  const out: Citation[] = [];
  for (const c of citations) {
    const key = `${c.docId} §${c.section}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

export async function runFullCycle(
  transcript: string,
  invoiceId: string,
  contractId: string,
  sessionId: string,
  referenceId: string,
  started: number
): Promise<AgentResult> {
  const plan: PlanStep[] = [
    { label: "Understand instruction", status: "done", detail: `Full-cycle review of ${invoiceId} vs ${contractId}` },
    { label: "Retrieve invoice, contract and policies", status: "done" },
    { label: "Compare every invoice line against the rate card", status: "done" },
    { label: "Check for duplicate billing", status: "done" },
    { label: "Draft audit findings for human approval", status: "done" },
    { label: "Draft vendor follow-up email", status: "done" },
    { label: "Check contract renewal and draft renewal log", status: "done" },
  ];

  // --- Step 1: audit check (rate comparison + duplicate detection) ---
  const invoice = getDoc(invoiceId);
  const contract = getDoc(contractId);
  const auditCitations = retrieve(
    `invoice ${invoiceId} contract ${contractId} rate card mismatch duplicate audit check`,
    [invoiceId, contractId, "POL-AUD-02"],
    5
  );
  const auditFindings = computeAuditFindings(
    invoice.text,
    contract.text,
    invoiceId,
    contractId,
    auditCitations
  );
  const disputed = auditFindings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
  const meta = parseInvoiceMeta(invoice.text);
  const invoiceTotal = parseInt((meta["Invoice total"] ?? "0").replace(/[^0-9]/g, ""), 10) || 0;
  const payable = invoiceTotal - disputed;

  logEntry({
    referenceId,
    sessionId,
    actor: "agent",
    action: "tool_audit_check",
    flow: "full-cycle",
    transcript,
    citations: auditCitations.map((c) => `${c.docId} §${c.section}`),
    detail: `Audit check on ${invoiceId} vs ${contractId} found ${auditFindings.length} finding(s) totalling ${inr(disputed)} in dispute.`,
    amountInr: disputed || undefined,
  });

  // --- Step 2: vendor follow-up email draft ---
  const vendorData = await buildVendorFollowupDraft(invoiceId, contractId, referenceId);

  logEntry({
    referenceId,
    sessionId,
    actor: "agent",
    action: "tool_vendor_followup",
    flow: "full-cycle",
    transcript,
    citations: vendorData.citations.map((c) => `${c.docId} §${c.section}`),
    detail: `Vendor follow-up drafted for ${invoiceId}: ${vendorData.overdueDays} days overdue (due ${vendorData.dueDate}, ${vendorData.total}); ${inr(vendorData.disputed)} in dispute.`,
    amountInr: vendorData.disputed || undefined,
  });

  // --- Step 3: contract renewal check ---
  const contractingData = await buildContractingDraft(contractId, referenceId);

  logEntry({
    referenceId,
    sessionId,
    actor: "agent",
    action: "tool_contract_check",
    flow: "full-cycle",
    transcript,
    citations: contractingData.citations.map((c) => `${c.docId} §${c.section}`),
    detail: `Contract ${contractId}: payment terms ${contractingData.terms}; renewal ${contractingData.renewal}; notice deadline ${contractingData.notice}.`,
  });

  // --- Combine: findings keep their own citations ---
  const findings: Finding[] = [
    ...auditFindings,
    ...vendorData.findings,
    ...contractingData.findings,
  ];

  // --- Citations: union of all three steps, deduped, covering all four docs ---
  let citations = dedupeCitations([
    ...auditCitations,
    ...vendorData.citations,
    ...contractingData.citations,
  ]);
  const requiredDocs = [invoiceId, contractId, "POL-VP-01", "POL-AUD-02"];
  for (const docId of requiredDocs) {
    if (!citations.some((c) => c.docId === docId)) {
      citations = dedupeCitations([...citations, ...retrieve(docId, [docId], 2)]);
    }
  }

  const body =
    `FULL-CYCLE REVIEW — ${invoiceId} / ${contractId} (${referenceId})\n\n` +
    `1. Audit findings\n` +
    auditFindings.map((f, i) => `${i + 1}. ${f.title}: ${f.detail}`).join("\n") +
    `\nTotal amount in dispute: ${inr(disputed)}. Invoice total ${inr(invoiceTotal)}; correct payable amount if findings are upheld: ${inr(payable)}. ` +
    `Recommendation: place ${invoiceId} on payment hold for ${inr(disputed)} pending vendor confirmation.\n\n` +
    `2. Vendor follow-up email (draft)\n` +
    `Subject: ${vendorData.draft.subject}\n\n${vendorData.draft.body}\n\n` +
    `3. Renewal log (draft)\n` +
    `${contractingData.draft.body}\n\n` +
    `Nothing in this chain has executed yet. One human approval executes the payment hold, the vendor email and the renewal log together; rejecting executes nothing.`;

  const rateFinding = auditFindings.find((f) => f.title.startsWith("Rate mismatch"));
  const duplicateFinding = auditFindings.find((f) => f.title.startsWith("Duplicate billing"));
  const renewalShort = contractingData.renewal.replace("March", "Mar");
  const summary =
    `Full-cycle review of ${invoiceId} against ${contractId} found ${inr(disputed)} in dispute ` +
    `(${inr(rateFinding?.amountInr ?? 0)} rate over-billing and ${inr(duplicateFinding?.amountInr ?? 0)} duplicate billing), leaving a correct payable of ${inr(payable)}; ` +
    `the invoice is ${vendorData.overdueDays} days overdue, so a vendor follow-up email is drafted, ` +
    `and contract ${contractId} renews on ${renewalShort}, so a renewal log is drafted. ` +
    `The whole chain awaits one human approval, and nothing has been held, sent or logged yet.`;

  const result: AgentResult = {
    referenceId,
    sessionId,
    flow: FULL_CYCLE_FLOW,
    flowLabel: "Full-cycle review",
    transcript,
    plan,
    summary,
    findings,
    draft: {
      kind: "finding",
      subject: `Full-cycle review — ${invoiceId} / ${contractId}`,
      body,
    },
    citations,
    requiresApproval: true,
    approvalNote:
      "Approving executes the whole chain: the payment hold on the disputed amount, the vendor follow-up email, and the renewal log. Rejecting executes nothing.",
    latencyMs: Date.now() - started,
    engine: vendorData.engine,
    engineLabel: engineLabel(),
    voiceConfirmation: `Full-cycle review complete. ${inr(disputed)} in dispute on invoice ${invoiceId}, correct payable ${inr(payable)}, ${vendorData.overdueDays} days overdue, contract renews ${contractingData.renewal}. Reference ${referenceId}. Awaiting your approval for the whole chain.`,
  };

  logEntry({
    referenceId,
    sessionId,
    actor: "agent",
    action: "flow_executed_pending_approval",
    flow: "full-cycle",
    transcript,
    citations: citations.map((c) => `${c.docId} §${c.section}`),
    detail: summary,
    amountInr: disputed || undefined,
  });

  return result;
}

// ------------------------------------------------------------- approval gate

export interface FullCycleApprovalResult {
  confirmation: string;
  actions: string[];
}

const EXECUTED_ACTIONS = [
  "fullcycle_payment_hold",
  "fullcycle_vendor_email_sent",
  "fullcycle_renewal_logged",
] as const;

const ACTION_LABELS: Record<(typeof EXECUTED_ACTIONS)[number], string> = {
  fullcycle_payment_hold: "payment hold",
  fullcycle_vendor_email_sent: "vendor email sent",
  fullcycle_renewal_logged: "renewal logged",
};

/** Execute (or reject) a pending full-cycle result. The ledger is wired
 *  by the coordinator; this only logs the executed actions to the audit
 *  trail and returns the confirmation. */
export function executeFullCycleApproval(
  result: AgentResult,
  decision: "approved" | "edited" | "rejected",
  editedText?: string
): FullCycleApprovalResult {
  const citations = result.citations.map((c) => `${c.docId} §${c.section}`);
  const disputed = result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);

  if (decision === "rejected") {
    logEntry({
      referenceId: result.referenceId,
      sessionId: result.sessionId,
      actor: "human",
      action: "fullcycle_rejected",
      flow: "full-cycle",
      citations,
      detail: `Human rejected the full-cycle review for ${result.referenceId}. Nothing executed: no payment hold, no vendor email sent, and no renewal log written.`,
      decision,
      amountInr: disputed || undefined,
    });
    return {
      confirmation: `Rejected. Nothing executed for reference ${result.referenceId}: no payment hold, no vendor email sent, and no renewal log written.`,
      actions: [],
    };
  }

  const verb = decision === "edited" ? "edited and approved" : "approved";
  for (const action of EXECUTED_ACTIONS) {
    logEntry({
      referenceId: result.referenceId,
      sessionId: result.sessionId,
      actor: "human",
      action,
      flow: "full-cycle",
      citations,
      detail:
        `Human ${verb} the full-cycle review for ${result.referenceId}. Executed: ${ACTION_LABELS[action]} (${action}).` +
        (editedText ? ` Edited text: ${editedText}` : ""),
      decision,
      amountInr: disputed || undefined,
    });
  }

  return {
    confirmation:
      `${decision === "edited" ? "Approved with your edits" : "Approved"}. ` +
      `Executed for reference ${result.referenceId}: ` +
      `payment hold (fullcycle_payment_hold), ` +
      `vendor email sent (fullcycle_vendor_email_sent), ` +
      `and renewal logged (fullcycle_renewal_logged).`,
    actions: [...EXECUTED_ACTIONS],
  };
}
