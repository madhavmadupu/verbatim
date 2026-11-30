// Verbatim — findings correctness: generalised rate comparison, not-found
// guard for unknown IDs, ledger NaN guard.
// Contract text and INV-4821 / INV-4819 are the REAL seed documents
// (INV-4821: ₹7,500 over-billing + ₹1,100 duplicate = ₹8,600).
// Invoices built by synthInvoice() below are SYNTHETIC inline fixtures.
import { describe, it, expect } from "vitest";
import { computeAuditFindings, runFlow } from "../src/lib/flows";
import { getDoc, retrieve } from "../src/lib/corpus";
import { postEntry } from "../src/lib/ledger";

delete process.env.GEMINI_API_KEY;

const contract = getDoc("CNT-104").text;
const citations = retrieve("rate card mismatch", ["CNT-104", "INV-4821"], 4);

/** SYNTHETIC invoice: rows are [description, qty, rate, amount]. */
function synthInvoice(rows: Array<[string, string, number, number]>): string {
  const body = rows.map(([d, q, r, a], i) => `| ${i + 1} | ${d} | ${q} | ₹${r.toLocaleString("en-IN")} | ₹${a.toLocaleString("en-IN")} |`);
  return ["| # | Description | Qty | Unit rate billed | Amount |", "|---|---|---|---|---|", ...body].join("\n");
}
const audit = (inv: string) => computeAuditFindings(inv, contract, "INV-SYNTH", "CNT-104", citations);

describe("rate comparison — all five rate-card services", () => {
  it("(i) security night shift over-billed: 1600 vs 1400 x 30 days = one 6000 finding", () => {
    const f = audit(synthInvoice([["Security guard, night shift — synthetic month", "30 days", 1600, 48000]]));
    expect(f).toHaveLength(1);
    expect(f[0].title).toBe("Rate mismatch on security guard (night shift)");
    expect(f[0].amountInr).toBe(6000);
  });

  it("(ii) pest control over-billed monthly: 5500 vs 4500 x 1 month = 1000", () => {
    const f = audit(synthInvoice([["Pest control — synthetic month", "1 month", 5500, 5500]]));
    expect(f).toHaveLength(1);
    expect(f[0].title).toBe("Rate mismatch on pest control (monthly)");
    expect(f[0].amountInr).toBe(1000);
  });

  it("(iii) unit mismatch: pest control billed per day flags the line amount", () => {
    const f = audit(synthInvoice([["Pest control — synthetic month", "30 days", 5000, 150000]]));
    expect(f).toHaveLength(1);
    expect(f[0].amountInr).toBe(150000);
    expect(f[0].detail).toContain("could not be aligned");
  });

  it("HVAC over-billed per quarter: 13000 vs 12000 x 1 quarter = 1000", () => {
    const f = audit(synthInvoice([["HVAC preventive maintenance — synthetic quarter", "1 quarter", 13000, 13000]]));
    expect(f.map((x) => x.amountInr)).toEqual([1000]);
  });

  it("lines at or below the contracted rate produce no finding", () => {
    const f = audit(
      synthInvoice([
        ["Security guard, day shift — synthetic", "30 days", 1100, 33000],
        ["Security guard, night shift — synthetic", "30 days", 1300, 39000],
        ["Pest control — synthetic", "1 month", 4500, 4500],
      ])
    );
    expect(f).toHaveLength(0);
  });

  it("a day-shift line is never matched to the night-shift rate", () => {
    // 1200 is above day (1100) but below night (1400): must flag 100 x 10, not be ignored.
    const f = audit(synthInvoice([["Security guard, day shift — synthetic", "10 days", 1200, 12000]]));
    expect(f.map((x) => x.amountInr)).toEqual([1000]);
    expect(f[0].title).toContain("day shift");
  });
});

describe("seed invoices", () => {
  it("(vi) clean INV-4819 yields zero findings", () => {
    expect(computeAuditFindings(getDoc("INV-4819").text, contract, "INV-4819", "CNT-104", citations)).toEqual([]);
  });

  it("(vii) INV-4821 still yields exactly 7500 (cleaning) + 1100 (duplicate)", () => {
    const f = computeAuditFindings(getDoc("INV-4821").text, contract, "INV-4821", "CNT-104", citations);
    expect(f.map((x) => x.amountInr).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([1100, 7500]);
    expect(f.reduce((s, x) => s + (x.amountInr ?? 0), 0)).toBe(8600);
    expect(f.map((x) => x.title)).toContain("Rate mismatch on daily cleaning services");
  });
});

describe("unknown invoice / contract IDs return a not-found result", () => {
  function expectNotFound(r: Awaited<ReturnType<typeof runFlow>>, flow: string) {
    expect(r.flow).toBe(flow);
    expect(r.findings).toEqual([]);
    expect(r.draft.kind).toBe("none");
    expect(r.draft.body).toBe("");
    expect(r.requiresApproval).toBe(false);
    expect(r.approvalNote).toBe("");
    expect(r.voiceConfirmation).toBe("");
    expect(r.summary).toContain("not found");
    expect(r.summary.toLowerCase()).not.toContain("no mismatches");
    expect(r.plan.some((p) => p.status === "done" && p.detail === "not found")).toBe(true);
  }

  it("(iv) unknown invoice on audit-check", async () => {
    const r = await runFlow("Verify invoice INV-9999 against contract CNT-104 and flag mismatches");
    expectNotFound(r, "audit-check");
    expect(r.summary).toContain("INV-9999");
  });

  it("(v) unknown contract on contracting", async () => {
    const r = await runFlow("Pull the payment terms from contract CNT-999 and log the renewal date");
    expectNotFound(r, "contracting");
    expect(r.summary).toContain("CNT-999");
  });

  it("(ix) unknown invoice on vendor follow-up", async () => {
    const r = await runFlow("Chase the vendor on pending invoice INV-9999 and draft the email");
    expectNotFound(r, "vendor-followup");
  });

  it("both missing IDs are named", async () => {
    const r = await runFlow("Verify invoice INV-9999 against contract CNT-999 and flag mismatches");
    expectNotFound(r, "audit-check");
    expect(r.summary).toContain("INV-9999");
    expect(r.summary).toContain("CNT-999");
  });

  it("unknown invoice on full-cycle is covered by the same guard", async () => {
    const r = await runFlow("Do the full check on invoice INV-9999: audit it, chase the vendor and check the contract renewal");
    expectNotFound(r, "full-cycle");
  });

  it("contracting ignores an unknown invoice mentioned alongside a known contract", async () => {
    const r = await runFlow("Pull the payment terms from contract CNT-104 for INV-9999 and log the renewal date");
    expect(r.flow).toBe("contracting");
    expect(r.requiresApproval).toBe(true);
  });

  it("omitted IDs keep the demo defaults (no not-found)", async () => {
    const r = await runFlow("Chase the vendor on the pending invoice and draft the email");
    expect(r.flow).toBe("vendor-followup");
    expect(r.requiresApproval).toBe(true);
  });
});

describe("ledger NaN guard", () => {
  it("(viii) NaN amount is stored as undefined", () => {
    const { entry } = postEntry("findings-test-nan", { referenceId: "VRB-FT-NAN", type: "payment_hold", amountInr: NaN });
    expect(entry.amountInr).toBeUndefined();
  });

  it("(viii) Infinity amount is stored as undefined; finite amounts are kept", () => {
    expect(postEntry("findings-test-inf", { referenceId: "VRB-FT-INF", type: "payment_hold", amountInr: Infinity }).entry.amountInr).toBeUndefined();
    expect(postEntry("findings-test-ok", { referenceId: "VRB-FT-OK", type: "payment_hold", amountInr: 8600 }).entry.amountInr).toBe(8600);
  });
});
