// Verbatim — idempotent ledger tests.
// Runs against a temp VERBATIM_DATA_DIR (tests/setup.ts), so no test
// touches src/data/audit-trail.json or the real ledger file.
// Figures used are the only ones in src/data: INV-4821, ₹8,600 disputed.
import { describe, it, expect } from "vitest";
import { postEntry, undoEntry, listEntries, getEntryByKey } from "../src/lib/ledger";
import { listEntries as listAuditEntries } from "../src/lib/audit";

describe("ledger — idempotent posting", () => {
  it("(a) posting the same idempotency key twice yields one posted entry and deduped: true", () => {
    const first = postEntry("test-hold-001", {
      referenceId: "VRB-TEST-001",
      type: "payment_hold",
      amountInr: 8600,
      invoiceId: "INV-4821",
      contractId: "CNT-104",
    });
    expect(first.deduped).toBe(false);
    expect(first.entry.status).toBe("posted");
    expect(first.entry.amountInr).toBe(8600);

    const second = postEntry("test-hold-001", {
      referenceId: "VRB-TEST-001-DUP",
      type: "payment_hold",
      amountInr: 8600,
      invoiceId: "INV-4821",
      contractId: "CNT-104",
    });
    expect(second.deduped).toBe(true);
    expect(second.entry).toEqual(first.entry);
    expect(second.entry.referenceId).toBe("VRB-TEST-001");

    const posted = listEntries().filter((e) => e.idempotencyKey === "test-hold-001");
    expect(posted).toHaveLength(1);
    expect(posted[0].status).toBe("posted");
    expect(getEntryByKey("test-hold-001")?.referenceId).toBe("VRB-TEST-001");
    expect(getEntryByKey("no-such-key")).toBeUndefined();
  });

  it("(b) undo of a posted entry marks it reversed and creates a reversal with the same amount", () => {
    const posted = postEntry("test-undo-001", {
      referenceId: "VRB-TEST-002",
      type: "payment_hold",
      amountInr: 8600,
      invoiceId: "INV-4821",
      contractId: "CNT-104",
    });
    expect(posted.deduped).toBe(false);

    const result = undoEntry("VRB-TEST-002");
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.original.status).toBe("reversed");
    expect(result.original.referenceId).toBe("VRB-TEST-002");
    expect(result.reversal.type).toBe("reversal");
    expect(result.reversal.status).toBe("posted");
    expect(result.reversal.amountInr).toBe(8600);
    expect(result.reversal.invoiceId).toBe("INV-4821");
    expect(result.reversal.contractId).toBe("CNT-104");
    expect(result.reversal.reversalOf).toBe("VRB-TEST-002");
    expect(result.reversal.referenceId).toMatch(/^VRB-REV-2026-\d+$/);
    expect(result.reversal.referenceId).not.toBe("VRB-TEST-002");

    // Original is NEVER deleted: still present in the ledger, marked reversed.
    const all = listEntries();
    const original = all.find((e) => e.referenceId === "VRB-TEST-002");
    expect(original).toBeDefined();
    expect(original?.status).toBe("reversed");
    expect(all.find((e) => e.referenceId === result.reversal.referenceId)).toBeDefined();
  });

  it("(c) undo of an unknown referenceId returns ok: false", () => {
    const result = undoEntry("VRB-TEST-UNKNOWN-999");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(typeof result.reason).toBe("string");
    expect(result.reason.length).toBeGreaterThan(0);
  });

  it("(d) undoing twice fails the second time", () => {
    postEntry("test-undo-twice-001", {
      referenceId: "VRB-TEST-003",
      type: "vendor_email_sent",
      invoiceId: "INV-4821",
    });
    const first = undoEntry("VRB-TEST-003");
    expect(first.ok).toBe(true);

    const second = undoEntry("VRB-TEST-003");
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(typeof second.reason).toBe("string");

    // Exactly one reversal entry for the original.
    const reversals = listEntries().filter((e) => e.reversalOf === "VRB-TEST-003");
    expect(reversals).toHaveLength(1);
  });

  it("(e) the audit trail contains the post, dedupe, undo and reversal actions", () => {
    postEntry("test-audit-001", {
      referenceId: "VRB-TEST-004",
      type: "payment_hold",
      amountInr: 8600,
      invoiceId: "INV-4821",
    });
    // Second post with the same key triggers the dedupe audit entry.
    postEntry("test-audit-001", {
      referenceId: "VRB-TEST-004-DUP",
      type: "payment_hold",
      amountInr: 8600,
      invoiceId: "INV-4821",
    });
    const undone = undoEntry("VRB-TEST-004");
    expect(undone.ok).toBe(true);

    const actions = listAuditEntries().map((e) => e.action);
    expect(actions).toContain("ledger_write_posted");
    expect(actions).toContain("ledger_write_deduped");
    expect(actions).toContain("ledger_undo");
    expect(actions).toContain("ledger_reversal_posted");

    // The undo/reversal audit entries are attributed to the human.
    const audit = listAuditEntries();
    expect(audit.find((e) => e.action === "ledger_undo")?.actor).toBe("human");
    expect(audit.find((e) => e.action === "ledger_reversal_posted")?.actor).toBe("human");
    expect(audit.find((e) => e.action === "ledger_write_posted")?.actor).toBe("agent");
  });
});
