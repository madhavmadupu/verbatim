// Verbatim — coordinator integration: honest engine labels, approval guard,
// resolved-ID ledger posts, incomplete full-cycle results never pending.
import { describe, it, expect, vi } from "vitest";

// Passthrough wrapper so one test can force a draft step to throw.
vi.mock("../src/lib/gemini", async (orig) => {
  const actual = await orig<typeof import("../src/lib/gemini")>();
  return { ...actual, draftWithGemini: vi.fn(actual.draftWithGemini) };
});

import { runFlow, executeApproval, getPending } from "../src/lib/flows";
import { labelFor, draftWithGemini } from "../src/lib/gemini";
import { listEntries } from "../src/lib/ledger";
import { runFullCycle } from "../src/lib/orchestration";

delete process.env.GEMINI_API_KEY;

describe("labelFor", () => {
  it("gemini-text gives the Gemini label", () => {
    expect(labelFor("gemini-text")).toBe("Gemini (gemini-2.5-flash)");
  });
  it("demo-mock with a reason says Gemini was unavailable", () => {
    expect(labelFor("demo-mock", "timed out")).toBe("Demo engine — Gemini unavailable, on-device fallback");
  });
  it("demo-mock without a reason says to set GEMINI_API_KEY", () => {
    expect(labelFor("demo-mock")).toBe("Demo engine — set GEMINI_API_KEY for live Gemini");
  });
});

describe("coordinator integration", () => {
  it("executeApproval refuses a result with nothing to approve", async () => {
    const r = await runFlow("check invoice INV-4819");
    expect(r.requiresApproval).toBe(false);
    const a = executeApproval(r.referenceId, "approved");
    expect(a.ok).toBe(false);
    expect(listEntries().some((e) => e.referenceId === r.referenceId)).toBe(false);
  });

  it("posts the self-corrected invoice ID to the ledger", async () => {
    const r = await runFlow("INV-4819 nahi nahi, 4821 check karo");
    expect(r.invoiceId).toBe("INV-4821");
    expect(r.findings.length).toBeGreaterThan(0);
    expect(executeApproval(r.referenceId, "approved").ok).toBe(true);
    const posted = listEntries().filter((e) => e.referenceId === r.referenceId);
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.every((e) => e.invoiceId === "INV-4821")).toBe(true);
  });

  it("labels the keyless engine honestly", async () => {
    const r = await runFlow("check invoice INV-4821");
    expect(r.engineLabel).toContain("set GEMINI_API_KEY");
  });

  it("an unknown contract is not found: nothing pending (runFullCycle itself handles it gracefully)", async () => {
    const r = await runFlow("full review of INV-4821 and CNT-999");
    expect(r.requiresApproval).toBe(false);
    expect(getPending(r.referenceId)).toBeUndefined();
    // Called directly, runFullCycle does not fail for an unknown contract.
    const direct = await runFullCycle("full review of INV-4821 and CNT-999", "INV-4821", "CNT-999", "test-session", "test-ref-incomplete", Date.now());
    expect(direct.draft.kind).toBe("finding");
  });

  it("a full-cycle result with a failed step is incomplete and not pending", async () => {
    vi.mocked(draftWithGemini).mockRejectedValueOnce(new Error("boom"));
    const r = await runFlow("Do the full check on invoice INV-4821: audit it, chase the vendor and check the renewal");
    expect(r.flow).toBe("full-cycle");
    expect(r.requiresApproval).toBe(false);
    expect(r.draft.kind).toBe("none");
    expect(getPending(r.referenceId)).toBeUndefined();
    expect(executeApproval(r.referenceId, "approved").ok).toBe(false);
  });
});
