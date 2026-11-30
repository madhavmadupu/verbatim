// Verbatim — full-cycle orchestration tests.
// Runs against a temp audit-trail dir (see tests/setup.ts), so the
// tracked src/data/audit-trail.json is never touched.
import { describe, it, expect } from "vitest";
import { listEntries } from "../src/lib/audit";
import { runFullCycle, executeFullCycleApproval } from "../src/lib/orchestration";

const TRANSCRIPT =
  "Run the full cycle on invoice INV-4821 against contract CNT-104: audit it, chase the vendor, and check the renewal.";

function entriesFor(referenceId: string) {
  return listEntries().filter((e) => e.referenceId === referenceId);
}

describe("runFullCycle", () => {
  it("returns the 2 audit findings plus the vendor finding plus the 2 contracting findings", async () => {
    const result = await runFullCycle(TRANSCRIPT, "INV-4821", "CNT-104", "SES-T1", "VRB-FUL-2026-9001", Date.now());

    expect(result.flow).toBe("full-cycle");
    expect(result.findings).toHaveLength(5);

    const auditFindings = result.findings.filter(
      (f) => f.title.startsWith("Rate mismatch") || f.title.startsWith("Duplicate billing")
    );
    expect(auditFindings).toHaveLength(2);
    expect(auditFindings.map((f) => f.amountInr).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([1100, 7500]);

    const vendorFindings = result.findings.filter((f) => f.title.includes("Follow-up triggered"));
    expect(vendorFindings).toHaveLength(1);
    expect(vendorFindings[0].detail).toContain("25 days overdue");

    const contractingFindings = result.findings.filter(
      (f) => f.title === "Payment terms on file for CNT-104" || f.title === "Renewal terms on file for CNT-104"
    );
    expect(contractingFindings).toHaveLength(2);

    // Summary states the chain figures and the single approval gate.
    expect(result.summary).toContain("₹8,600");
    expect(result.summary).toContain("₹1,51,998");
    expect(result.summary).toContain("25 days overdue");
    expect(result.summary).toContain("15 Mar 2027");
    expect(result.requiresApproval).toBe(true);
    expect(result.approvalNote).toContain("payment hold");
    expect(result.approvalNote).toContain("vendor follow-up email");
    expect(result.approvalNote).toContain("renewal log");
    expect(result.voiceConfirmation).toContain("VRB-FUL-2026-9001");

    // Plan shows one step per tool call, in chain order.
    expect(result.plan.map((p) => p.label)).toEqual([
      "Understand instruction",
      "Retrieve invoice, contract and policies",
      "Compare every invoice line against the rate card",
      "Check for duplicate billing",
      "Draft audit findings for human approval",
      "Draft vendor follow-up email",
      "Check contract renewal and draft renewal log",
    ]);
  });

  it("citations cover all four docs INV-4821, CNT-104, POL-VP-01 and POL-AUD-02", async () => {
    const result = await runFullCycle(TRANSCRIPT, "INV-4821", "CNT-104", "SES-T2", "VRB-FUL-2026-9002", Date.now());
    const docIds = new Set(result.citations.map((c) => c.docId));
    expect(docIds.has("INV-4821")).toBe(true);
    expect(docIds.has("CNT-104")).toBe(true);
    expect(docIds.has("POL-VP-01")).toBe(true);
    expect(docIds.has("POL-AUD-02")).toBe(true);

    // No duplicate docId+section pairs.
    const keys = result.citations.map((c) => `${c.docId} §${c.section}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("draft body contains all three labelled sections", async () => {
    const result = await runFullCycle(TRANSCRIPT, "INV-4821", "CNT-104", "SES-T3", "VRB-FUL-2026-9003", Date.now());
    expect(result.draft.kind).toBe("finding");
    expect(result.draft.subject).toBe("Full-cycle review: INV-4821 / CNT-104");
    expect(result.draft.body).toContain("1. Audit findings");
    expect(result.draft.body).toContain("2. Vendor follow-up email (draft)");
    expect(result.draft.body).toContain("3. Renewal log (draft)");
    expect(result.draft.body).toContain("₹8,600");
    expect(result.draft.body).toContain("15 March 2027");
  });

  it("audit trail contains the three tool_* entries plus flow_executed_pending_approval", async () => {
    const referenceId = "VRB-FUL-2026-9004";
    await runFullCycle(TRANSCRIPT, "INV-4821", "CNT-104", "SES-T4", referenceId, Date.now());
    const actions = entriesFor(referenceId).map((e) => e.action);
    expect(actions).toContain("tool_audit_check");
    expect(actions).toContain("tool_vendor_followup");
    expect(actions).toContain("tool_contract_check");
    expect(actions).toContain("flow_executed_pending_approval");
    const toolEntries = entriesFor(referenceId).filter((e) => e.action.startsWith("tool_"));
    expect(toolEntries.every((e) => e.actor === "agent" && e.flow === "full-cycle")).toBe(true);
  });
});

describe("executeFullCycleApproval", () => {
  it("approved logs the three fullcycle_* entries and the confirmation names all three actions", async () => {
    const referenceId = "VRB-FUL-2026-9005";
    const result = await runFullCycle(TRANSCRIPT, "INV-4821", "CNT-104", "SES-T5", referenceId, Date.now());
    const out = executeFullCycleApproval(result, "approved");

    expect(out.actions).toEqual([
      "fullcycle_payment_hold",
      "fullcycle_vendor_email_sent",
      "fullcycle_renewal_logged",
    ]);
    expect(out.confirmation).toContain("fullcycle_payment_hold");
    expect(out.confirmation).toContain("fullcycle_vendor_email_sent");
    expect(out.confirmation).toContain("fullcycle_renewal_logged");
    expect(out.confirmation).toContain(referenceId);

    const actions = entriesFor(referenceId).map((e) => e.action);
    expect(actions).toContain("fullcycle_payment_hold");
    expect(actions).toContain("fullcycle_vendor_email_sent");
    expect(actions).toContain("fullcycle_renewal_logged");
    const executed = entriesFor(referenceId).filter((e) => e.action.startsWith("fullcycle_") && e.action !== "fullcycle_rejected");
    expect(executed).toHaveLength(3);
    expect(executed.every((e) => e.actor === "human" && e.flow === "full-cycle" && e.decision === "approved")).toBe(true);
  });

  it("rejected logs fullcycle_rejected and no fullcycle_* execution entries", async () => {
    const referenceId = "VRB-FUL-2026-9006";
    const result = await runFullCycle(TRANSCRIPT, "INV-4821", "CNT-104", "SES-T6", referenceId, Date.now());
    const out = executeFullCycleApproval(result, "rejected");

    expect(out.actions).toEqual([]);
    expect(out.confirmation).toContain("Nothing executed");
    expect(out.confirmation).toContain(referenceId);

    const actions = entriesFor(referenceId).map((e) => e.action);
    expect(actions).toContain("fullcycle_rejected");
    expect(actions).not.toContain("fullcycle_payment_hold");
    expect(actions).not.toContain("fullcycle_vendor_email_sent");
    expect(actions).not.toContain("fullcycle_renewal_logged");
  });
});
