// Integration tests — coordinator wiring: full-cycle dispatch, ledger
// posting on approval, undo of a whole chain, and the three original
// flows still working. All figures come from the real seed corpus
// (INV-4821: ₹7,500 over-billing + ₹1,100 duplicate = ₹8,600 disputed,
// ₹1,51,998 payable; 25 days overdue; renewal 15 Mar 2027).
import { describe, it, expect } from "vitest";
import { runFlow, executeApproval, undoLedgerReference } from "../src/lib/flows";
import { listEntries as listLedger, postEntry, undoAll } from "../src/lib/ledger";
import { listEntries as listAudit } from "../src/lib/audit";

const FULL_CYCLE_CMD =
  "Do the full check on invoice INV-4821: audit it, chase the vendor and check the contract renewal";

describe("full-cycle wiring", () => {
  it("runFlow dispatches a full-cycle command with 5 findings and 4-doc citations", async () => {
    const r = await runFlow(FULL_CYCLE_CMD);
    expect(r.flow).toBe("full-cycle");
    expect(r.requiresApproval).toBe(true);
    expect(r.findings).toHaveLength(5);
    const disputed = r.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
    expect(disputed).toBe(8600);
    expect(r.summary).toContain("₹1,51,998");
    expect(r.summary).toContain("25 days overdue");
    expect(r.summary).toContain("15 Mar 2027");
    const docs = new Set(r.citations.map((c) => c.docId));
    for (const d of ["INV-4821", "CNT-104", "POL-VP-01", "POL-AUD-02"]) {
      expect(docs.has(d)).toBe(true);
    }
    expect(r.draft.body).toContain("1. Audit findings");
    expect(r.draft.body).toContain("2. Vendor follow-up email (draft)");
    expect(r.draft.body).toContain("3. Renewal log (draft)");
    expect(r.plan).toHaveLength(7);
  });

  it("approving a full-cycle chain posts 3 ledger entries and logs 3 actions", async () => {
    const r = await runFlow(FULL_CYCLE_CMD);
    const res = executeApproval(r.referenceId, "approved");
    expect(res.ok).toBe(true);
    expect(res.confirmation).toContain("payment hold");
    expect(res.confirmation).toContain("vendor follow-up draft logged");
    expect(res.confirmation).toContain("renewal logged");

    const posted = listLedger().filter(
      (e) => e.referenceId === r.referenceId && e.status === "posted"
    );
    expect(posted.map((e) => e.type).sort()).toEqual([
      "payment_hold",
      "renewal_log",
      "vendor_email_sent",
    ]);
    const hold = posted.find((e) => e.type === "payment_hold");
    expect(hold?.amountInr).toBe(8600);

    const actions = listAudit().map((a) => a.action);
    for (const a of ["fullcycle_payment_hold", "fullcycle_vendor_email_sent", "fullcycle_renewal_logged"]) {
      expect(actions).toContain(a);
    }
  });

  it("a second approval of the same chain is refused and posts nothing new", async () => {
    const r = await runFlow(FULL_CYCLE_CMD);
    expect(executeApproval(r.referenceId, "approved").ok).toBe(true);
    const before = listLedger().length;
    const second = executeApproval(r.referenceId, "approved");
    expect(second.ok).toBe(false);
    expect(listLedger().length).toBe(before);
  });

  it("undoing a full-cycle chain reverses all three entries", async () => {
    const r = await runFlow(FULL_CYCLE_CMD);
    executeApproval(r.referenceId, "approved");
    const undone = undoAll(r.referenceId);
    expect(undone.ok).toBe(true);
    if (undone.ok) {
      expect(undone.reversals).toHaveLength(3);
      expect(undone.reversals.every((x) => x.type === "reversal")).toBe(true);
      expect(undone.originals.every((x) => x.status === "reversed")).toBe(true);
    }
    expect(undoAll(r.referenceId).ok).toBe(false);

    // Cross-instance undo: this instance never saw the approval for
    // VRB-CYC-2026-9999, so the entries are rebuilt from the corpus
    // (same keys, ₹8,600 hold) and then reversed.
    const rebuilt = undoLedgerReference("VRB-CYC-2026-9999");
    expect(rebuilt.ok).toBe(true);
    if (rebuilt.ok) {
      expect(rebuilt.reversals).toHaveLength(3);
      expect(rebuilt.originals.find((x) => x.type === "payment_hold")?.amountInr).toBe(8600);
      expect(rebuilt.originals.every((x) => x.status === "reversed")).toBe(true);
    }
    expect(undoLedgerReference("VRB-CYC-2026-9999").ok).toBe(false);
    // Unknown prefixes and invoices outside the corpus are still "not
    // found": nothing is fabricated.
    expect(undoLedgerReference("VRB-XXX-2026-1").ok).toBe(false);
    expect(undoLedgerReference("VRB-AUD-2026-9998", { invoiceId: "INV-9999" }).ok).toBe(false);
    expect(listAudit().map((a) => a.action)).toContain("ledger_entries_rebuilt");
  });

  it("a Hinglish full-cycle command also dispatches the chain", async () => {
    const r = await runFlow("INV-4821 ka poora check karo, audit bhi, vendor ko email bhi, renewal bhi");
    expect(r.flow).toBe("full-cycle");
    expect(r.findings).toHaveLength(5);
  });
});

describe("ledger wiring on the original flows", () => {
  it("approving an audit check posts one payment-hold entry of ₹8,600", async () => {
    const r = await runFlow("Verify invoice INV-4821 against contract CNT-104 and flag mismatches");
    expect(r.findings).toHaveLength(2);
    const res = executeApproval(r.referenceId, "approved");
    expect(res.ok).toBe(true);
    const hold = listLedger().find(
      (e) => e.referenceId === r.referenceId && e.type === "payment_hold"
    );
    expect(hold?.amountInr).toBe(8600);
    expect(hold?.status).toBe("posted");
  });

  it("rejecting posts no ledger entry", async () => {
    const r = await runFlow("Verify invoice INV-4821 against contract CNT-104 and flag mismatches");
    expect(executeApproval(r.referenceId, "rejected").ok).toBe(true);
    expect(
      listLedger().filter((e) => e.referenceId === r.referenceId)
    ).toHaveLength(0);
  });

  it("replaying the same idempotency key dedupes instead of double-posting", () => {
    const first = postEntry("hold:TEST-1", {
      referenceId: "VRB-TEST-1",
      type: "payment_hold",
      amountInr: 8600,
      invoiceId: "INV-4821",
      contractId: "CNT-104",
    });
    const second = postEntry("hold:TEST-1", {
      referenceId: "VRB-TEST-1",
      type: "payment_hold",
      amountInr: 8600,
      invoiceId: "INV-4821",
      contractId: "CNT-104",
    });
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(listLedger().filter((e) => e.idempotencyKey === "hold:TEST-1")).toHaveLength(1);
  });
});

describe("original flows still work", () => {
  it("vendor follow-up still drafts the email with 25 days overdue", async () => {
    const r = await runFlow("Chase the vendor on pending invoice INV-4821 and draft the email");
    expect(r.flow).toBe("vendor-followup");
    expect(r.draft.body).toContain("INV-4821");
    expect(r.summary).toContain("25 days overdue");
  });

  it("contracting still extracts Net 30 and the 15 Mar 2027 renewal", async () => {
    const r = await runFlow("Pull the payment terms from contract CNT-104 and log the renewal date");
    expect(r.flow).toBe("contracting");
    expect(r.summary).toContain("Net 30");
    expect(r.summary).toContain("15 March 2027");
  });
});
