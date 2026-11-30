// Verbatim: orchestrated full-cycle flow (workstream 3).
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
import { labelFor } from "./gemini";
import {
  VendorFollowupData,
  ContractingData,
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

  const failedSteps: string[] = [];
  const failStep = (action: string, label: string, e: unknown) => {
    failedSteps.push(label);
    console.error(`[full-cycle] ${label} step failed:`, e);
    logEntry({
      referenceId,
      sessionId,
      actor: "agent",
      action: `${action}_failed`,
      flow: "full-cycle",
      transcript,
      detail: `Full-cycle ${label} step failed: ${e instanceof Error ? e.message : String(e)}. Nothing executed.`,
    });
  };

  // --- Step 1: audit check (rate comparison + duplicate detection) ---
  let auditCitations: Citation[] = [];
  let auditFindings: Finding[] = [];
  let disputed = 0;
  let invoiceTotal = 0;
  try {
    const invoice = getDoc(invoiceId);
    const contract = getDoc(contractId);
    auditCitations = retrieve(
      `invoice ${invoiceId} contract ${contractId} rate card mismatch duplicate audit check`,
      [invoiceId, contractId, "POL-AUD-02"],
      5
    );
    auditFindings = computeAuditFindings(invoice.text, contract.text, invoiceId, contractId, auditCitations);
    disputed = auditFindings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
    const meta = parseInvoiceMeta(invoice.text);
    invoiceTotal = parseInt((meta["Invoice total"] ?? "0").replace(/[^0-9]/g, ""), 10) || 0;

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
  } catch (e) {
    auditCitations = [];
    auditFindings = [];
    failStep("tool_audit_check", "audit check", e);
  }
  const payable = invoiceTotal - disputed;

  // --- Step 2: vendor follow-up email draft ---
  let vendorData: VendorFollowupData | undefined;
  try {
    vendorData = await buildVendorFollowupDraft(invoiceId, contractId, referenceId);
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
  } catch (e) {
    vendorData = undefined;
    failStep("tool_vendor_followup", "vendor follow-up", e);
  }

  // --- Step 3: contract renewal check ---
  let contractingData: ContractingData | undefined;
  try {
    contractingData = await buildContractingDraft(contractId, referenceId);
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
  } catch (e) {
    contractingData = undefined;
    failStep("tool_contract_check", "contract check", e);
  }

  // --- Any failed step: report incomplete, keep what succeeded, execute nothing ---
  if (failedSteps.length > 0 || !vendorData || !contractingData) {
    const partialCitations = dedupeCitations([
      ...auditCitations,
      ...(vendorData?.citations ?? []),
      ...(contractingData?.citations ?? []),
    ]);
    const incompleteSummary =
      `Full-cycle review of ${invoiceId} against ${contractId} is incomplete: ${failedSteps.join(", ")} failed. ` +
      `Nothing executed: no payment hold, no vendor email and no renewal log. Completed steps are kept in the audit trail for review.`;
    logEntry({
      referenceId,
      sessionId,
      actor: "agent",
      action: "flow_incomplete_nothing_executed",
      flow: "full-cycle",
      transcript,
      citations: partialCitations.map((c) => `${c.docId} §${c.section}`),
      detail: incompleteSummary,
    });
    return {
      referenceId,
      sessionId,
      flow: FULL_CYCLE_FLOW,
      flowLabel: `Full-cycle review, incomplete (${failedSteps.join(", ")} failed)`,
      transcript,
      plan: [
        plan[0],
        ...failedSteps.map((l) => ({ label: `Failed: ${l}`, status: "pending" as const, detail: "Step threw; nothing executed" })),
      ],
      summary: incompleteSummary,
      findings: [
        ...auditFindings,
        ...(vendorData?.findings ?? []),
        ...(contractingData?.findings ?? []),
      ],
      draft: { kind: "none", body: "" },
      citations: partialCitations,
      requiresApproval: false,
      approvalNote: "Nothing to approve: the review is incomplete and nothing was executed.",
      latencyMs: Date.now() - started,
      engine: vendorData?.engine ?? contractingData?.engine ?? "demo-mock",
      engineLabel: labelFor(vendorData?.engine ?? contractingData?.engine ?? "demo-mock", vendorData?.fallbackReason ?? contractingData?.fallbackReason),
      voiceConfirmation: `The full-cycle review is incomplete: ${failedSteps.join(", ")} failed. Nothing was executed. Reference ${referenceId}.`,
    };
  }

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
    `FULL-CYCLE REVIEW: ${invoiceId} / ${contractId} (${referenceId})\n\n` +
    `1. Audit findings\n` +
    auditFindings.map((f, i) => `${i + 1}. ${f.title}: ${f.detail}`).join("\n") +
    `\nTotal amount in dispute: ${inr(disputed)}. Invoice total ${inr(invoiceTotal)}; correct payable amount if findings are upheld: ${inr(payable)}. ` +
    `Recommendation: place ${invoiceId} on payment hold for ${inr(disputed)} pending vendor confirmation.\n\n` +
    `2. Vendor follow-up email (draft)\n` +
    (vendorData.trigger
      ? `Subject: ${vendorData.draft.subject}\n\n${vendorData.draft.body}\n\n`
      : `Not needed: ${invoiceId} is ${vendorData.overdueDays} days overdue, not over the 14-day follow-up threshold.\n\n`) +
    `3. Renewal log (draft)\n` +
    `${contractingData.draft.body}\n\n` +
    `Nothing in this chain has executed yet. One human approval executes the payment hold, the vendor follow-up log${vendorData.trigger ? "" : " (skipped here, not overdue)"} and the renewal log together; rejecting executes nothing. Demo: no email is actually sent.`;

  const rateFinding = auditFindings.find((f) => f.title.startsWith("Rate mismatch"));
  const duplicateFinding = auditFindings.find((f) => f.title.startsWith("Duplicate billing"));
  const renewalShort = contractingData.renewal.replace("March", "Mar");
  const summary =
    `Full-cycle review of ${invoiceId} against ${contractId} found ${inr(disputed)} in dispute ` +
    `(${inr(rateFinding?.amountInr ?? 0)} rate over-billing and ${inr(duplicateFinding?.amountInr ?? 0)} duplicate billing), leaving a correct payable of ${inr(payable)}; ` +
    (vendorData.trigger
      ? `the invoice is ${vendorData.overdueDays} days overdue, so a vendor follow-up email is drafted, `
      : `the invoice is ${vendorData.overdueDays} days overdue, not over the 14-day threshold, so no vendor follow-up is needed, `) +
    `and contract ${contractId} renews on ${renewalShort}, so a renewal log is drafted. ` +
    `The whole chain awaits one human approval, and nothing has been held or logged yet.`;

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
      subject: `Full-cycle review: ${invoiceId} / ${contractId}`,
      body,
    },
    citations,
    requiresApproval: true,
    followupTriggered: vendorData.trigger,
    approvalNote:
      "Approving executes the whole chain: the payment hold on the disputed amount, the vendor follow-up email (a draft, nothing is actually sent), and the renewal log. Rejecting executes nothing.",
    latencyMs: Date.now() - started,
    engine: vendorData.engine,
    engineLabel: labelFor(vendorData.engine, vendorData.fallbackReason),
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
  fullcycle_vendor_email_sent: "vendor follow-up draft logged",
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
      detail: `Human rejected the full-cycle review for ${result.referenceId}. Nothing executed: no payment hold, no vendor follow-up logged, and no renewal log written.`,
      decision,
      amountInr: disputed || undefined,
    });
    return {
      confirmation: `Rejected. Nothing executed for reference ${result.referenceId}: no payment hold, no vendor follow-up logged, and no renewal log written.`,
      actions: [],
    };
  }

  const verb = decision === "edited" ? "edited and approved" : "approved";
  // No vendor follow-up is logged when the invoice is not over the threshold (F-10).
  const executed = EXECUTED_ACTIONS.filter((a) => a !== "fullcycle_vendor_email_sent" || result.followupTriggered !== false);
  for (const action of executed) {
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
      executed.map((a) => `${ACTION_LABELS[a]} (${a})`).join(", ") + ".",
    actions: [...executed],
  };
}
