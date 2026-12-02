// Verbatim: orchestrated full-cycle flow (workstream 3).
// One spoken command chains the three core tools in a single flow:
//   (1) audit check on the invoice vs the contract (rate comparison +
//       duplicate detection), (2) vendor follow-up email draft,
//   (3) contract renewal check.
// With a Gemini key, Gemini chooses the tools and their order (agent-loop.ts);
// any step it does not complete runs in the fixed order above.
// Nothing executes before one human approval: approving executes the
// whole chain (payment hold + vendor email + renewal log); rejecting
// executes nothing. Reuses the coordinator's helpers from flows.ts;
// this module adds no new figures — every amount comes from the
// documents via computeAuditFindings / buildVendorFollowupDraft /
// buildContractingDraft.

import { getDoc, retrieve, parseInvoiceMeta, parseRateCard, Citation } from "./corpus";
import { logEntry } from "./audit";
import { labelFor, geminiAvailable, DRAFT_MODEL } from "./gemini";
import { runToolLoop, Tool } from "./agent-loop";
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

  // Each step runs at most once (a repeat call returns the first result) and
  // sets shared state only on success. Gemini calls the steps as tools; any
  // step it did not complete runs afterwards in the fixed order.
  const results = new Map<string, unknown>();
  const step = (key: string, fn: () => Promise<object>) => async () => {
    if (!results.has(key)) results.set(key, await fn());
    return results.get(key) as object;
  };
  const cites = (cs: Citation[]) => cs.map((c) => `${c.docId} §${c.section}`);

  let auditCitations: Citation[] = [];
  let auditFindings: Finding[] = [];
  let disputed = 0;
  let invoiceTotal = 0;
  let vendorData: VendorFollowupData | undefined;
  let contractingData: ContractingData | undefined;
  const searchCitations: Citation[] = [];

  // Step 1: audit check (rate comparison + duplicate detection)
  const audit = step("audit", async () => {
    const invoice = getDoc(invoiceId);
    const contract = getDoc(contractId);
    const citations = retrieve(
      `invoice ${invoiceId} contract ${contractId} rate card mismatch duplicate audit check`,
      [invoiceId, contractId, "POL-AUD-02"],
      5
    );
    const findings = computeAuditFindings(invoice.text, contract.text, invoiceId, contractId, citations);
    const total = findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
    const meta = parseInvoiceMeta(invoice.text);
    auditCitations = citations;
    auditFindings = findings;
    disputed = total;
    invoiceTotal = parseInt((meta["Invoice total"] ?? "0").replace(/[^0-9]/g, ""), 10) || 0;

    logEntry({
      referenceId,
      sessionId,
      actor: "agent",
      action: "tool_audit_check",
      flow: "full-cycle",
      transcript,
      citations: cites(citations),
      detail: `Audit check on ${invoiceId} vs ${contractId} found ${findings.length} finding(s) totalling ${inr(total)} in dispute.`,
      amountInr: total || undefined,
    });
    return {
      findings: findings.map((f) => ({ title: f.title, detail: f.detail, amountInr: f.amountInr, citation: cites([f.citation])[0] })),
      totalDisputedInr: total,
      invoiceTotalInr: invoiceTotal,
      correctPayableInr: invoiceTotal - total,
    };
  });

  // Step 2: vendor follow-up email draft
  const vendor = step("vendor", async () => {
    const data = await buildVendorFollowupDraft(invoiceId, contractId, referenceId);
    vendorData = data;
    logEntry({
      referenceId,
      sessionId,
      actor: "agent",
      action: "tool_vendor_followup",
      flow: "full-cycle",
      transcript,
      citations: cites(data.citations),
      detail: `Vendor follow-up drafted for ${invoiceId}: ${data.overdueDays} days overdue (due ${data.dueDate}, ${data.total}); ${inr(data.disputed)} in dispute.`,
      amountInr: data.disputed || undefined,
    });
    return {
      followupTriggered: data.trigger,
      overdueDays: data.overdueDays,
      dueDate: data.dueDate,
      total: data.total,
      disputedInr: data.disputed,
      emailSubject: data.draft.subject,
      citations: cites(data.citations),
    };
  });

  // Step 3: contract renewal check
  const contract = step("contract", async () => {
    const data = await buildContractingDraft(contractId, referenceId);
    contractingData = data;
    logEntry({
      referenceId,
      sessionId,
      actor: "agent",
      action: "tool_contract_check",
      flow: "full-cycle",
      transcript,
      citations: cites(data.citations),
      detail: `Contract ${contractId}: payment terms ${data.terms}; renewal ${data.renewal}; notice deadline ${data.notice}.`,
    });
    return { paymentTerms: data.terms, renewalDate: data.renewal, noticeDeadline: data.notice, citations: cites(data.citations) };
  });

  // --- Gemini plans: it picks the tools and their order ---
  const scope = (a: Record<string, string>) => {
    if (a.invoiceId !== undefined && a.invoiceId !== invoiceId) throw new Error(`${a.invoiceId} is not part of this request; use ${invoiceId}`);
    if (a.contractId !== undefined && a.contractId !== contractId) throw new Error(`${a.contractId} is not part of this request; use ${contractId}`);
  };
  const notFound = (id: string) => ({ status: "not_found", message: `${id} is not in the demo corpus`, retryable: false });
  const idParam = (what: string, eg: string) => ({ [`${what}Id`]: `${what[0].toUpperCase()}${what.slice(1)} ID, e.g. ${eg}` });
  const tools: Record<string, Tool> = {
    lookup_invoice: {
      description: "Read an invoice's status, due date, total and days overdue.",
      params: idParam("invoice", invoiceId),
      run: (a) => {
        scope(a);
        const doc = getDoc(invoiceId);
        if (!doc.text) return notFound(invoiceId);
        const m = parseInvoiceMeta(doc.text);
        return { invoiceId, status: m["Status"], dueDate: m["Due date"], total: m["Invoice total"], daysOverdue: m["Days overdue"] };
      },
    },
    lookup_contract: {
      description: "Read a contract's title and its rate card.",
      params: idParam("contract", contractId),
      run: (a) => {
        scope(a);
        const doc = getDoc(contractId);
        return doc.text ? { contractId, title: doc.title, ratesInr: Object.fromEntries(parseRateCard(doc.text)) } : notFound(contractId);
      },
    },
    search_policy_docs: {
      description: "Search the audit and vendor payment policies. Returns cited passages (document and section).",
      params: { query: "What to look for in the policies" },
      run: (a) => {
        const found = retrieve(a.query ?? "", ["POL-VP-01", "POL-AUD-02"], 3);
        searchCitations.push(...found);
        return { passages: found.map((c) => ({ citation: cites([c])[0], excerpt: c.excerpt })) };
      },
    },
    compute_audit_findings: {
      description: "Compare every invoice line with the contract rate card and detect duplicate billing. The only source of disputed amounts.",
      params: { ...idParam("invoice", invoiceId), ...idParam("contract", contractId) },
      run: (a) => (scope(a), audit()),
    },
    draft_vendor_email: {
      description: "Check the 14-day overdue rule for an invoice and draft the vendor follow-up email. Drafts only, nothing is sent.",
      params: { ...idParam("invoice", invoiceId), ...idParam("contract", contractId) },
      run: (a) => (scope(a), vendor()),
    },
    check_contract_renewal: {
      description: "Read the contract's payment terms, renewal date and notice deadline, and draft the renewal log. Drafts only.",
      params: idParam("contract", contractId),
      run: (a) => (scope(a), contract()),
    },
  };

  let loopNote = "";
  if (geminiAvailable()) {
    try {
      const trace = await runToolLoop(
        `You are the planner for Verbatim, a finance-ops audit agent. Use the tools to complete a full-cycle review of invoice ${invoiceId} against contract ${contractId}: audit it, check whether the vendor needs a follow-up, and check the contract renewal. Choose the tools and their order yourself. Every amount comes from tool results; never calculate or invent figures. You cannot post or approve anything: a human approves afterwards. When the review is complete, reply with one short sentence.`,
        transcript,
        tools,
        (t) =>
          logEntry({
            referenceId,
            sessionId,
            actor: "agent",
            action: "gemini_tool_turn",
            flow: "full-cycle",
            detail: `Gemini turn ${t.turn} (${DRAFT_MODEL}, ${t.ms} ms, tokens in ${t.tokensIn ?? "n/a"} / out ${t.tokensOut ?? "n/a"}): ${t.calls.map((c) => `${c.name} ${c.status} ${c.ms} ms`).join(", ")}.`,
          })
      );
      loopNote = trace.calls.length
        ? `Gemini chose: ${trace.calls.join(", ")} (${trace.turns} turns${trace.capped ? ", turn cap reached" : ""})`
        : "Gemini chose no tools";
    } catch (e) {
      loopNote = `Gemini tool loop unavailable (${e instanceof Error ? e.message : String(e)})`;
      console.error("[full-cycle]", loopNote);
      logEntry({ referenceId, sessionId, actor: "agent", action: "gemini_loop_unavailable", flow: "full-cycle", detail: `${loopNote}; fixed chain used.` });
    }
  }

  // --- Anything Gemini did not complete runs in the fixed order ---
  const doneByModel = new Set(results.keys());
  for (const [key, action, label, run] of [
    ["audit", "tool_audit_check", "audit check", audit],
    ["vendor", "tool_vendor_followup", "vendor follow-up", vendor],
    ["contract", "tool_contract_check", "contract check", contract],
  ] as const) {
    if (doneByModel.has(key)) continue;
    try {
      await run();
    } catch (e) {
      failStep(action, label, e);
    }
  }
  if (loopNote) {
    const fixed = [...results.keys()].filter((k) => !doneByModel.has(k));
    plan.splice(1, 0, {
      label: "Gemini tool loop",
      status: "done",
      detail: `${loopNote}${fixed.length ? `; fixed chain ran: ${fixed.join(", ")}` : ""}`,
    });
  }
  const payable = invoiceTotal - disputed;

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
    ...searchCitations,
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
