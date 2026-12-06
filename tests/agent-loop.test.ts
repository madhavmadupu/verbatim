// Function-calling loop tests. The SDK is mocked with scripted tool-call
// responses; the live Gemini API is never called.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setVertexEnv, clearVertexEnv } from "./vertex-env";

const gen = vi.hoisted(() => vi.fn());
const fail = vi.hoisted(() => ({ contract: 0 }));
const sent = vi.hoisted(() => [] as { contents: { role: string; parts: Record<string, unknown>[] }[] }[]);

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent: gen };
  },
}));

// Partial mock so one tool can throw on its first call(s).
vi.mock("../src/lib/flows", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/flows")>();
  return {
    ...orig,
    buildContractingDraft: (...a: Parameters<typeof orig.buildContractingDraft>) => {
      if (fail.contract-- > 0) throw new Error("boom");
      return orig.buildContractingDraft(...a);
    },
  };
});

const CMD = "Do the full check on invoice INV-4821: audit it, chase the vendor and check the contract renewal";
const A = { invoiceId: "INV-4821", contractId: "CNT-104" };
const calls = (...c: [string, Record<string, string>][]) => ({
  candidates: [{ content: { role: "model", parts: c.map(([name, args]) => ({ functionCall: { name, args } })) } }],
  usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 8 },
});
const say = (text: string) => ({ candidates: [{ content: { role: "model", parts: [{ text }] } }], text });

/** Loop turns (an object with contents) take the next scripted reply; classify and draft prompts get fixed text. */
function script(...turns: unknown[]) {
  let i = 0;
  gen.mockImplementation(async (arg: unknown) => {
    if (typeof (arg as { contents: unknown }).contents === "string") {
      return say((arg as { contents: string }).contents.includes("intent classifier") ? '{"flow":"full-cycle","confidence":0.9,"reason":"full review"}' : "Drafted by Gemini.");
    }
    sent.push(JSON.parse(JSON.stringify(arg)));
    const t = turns[Math.min(i++, turns.length - 1)];
    if (t instanceof Error) throw t;
    return t;
  });
}

async function load() {
  // No vi.resetModules: the partial flows mock is cached, and a reset would split ledger instances.
  const { runFullCycle } = await import("../src/lib/orchestration");
  const [flows, ledger, audit] = await Promise.all([
    import("../src/lib/flows"),
    import("../src/lib/ledger"),
    import("../src/lib/audit"),
  ]);
  return { ...flows, runFullCycle, ledger, audit };
}

const toolEntries = (audit: { listEntries: () => { referenceId: string; action: string }[] }, ref: string) =>
  audit.listEntries().filter((e) => e.referenceId === ref && /^tool_/.test(e.action) && !e.action.endsWith("_failed")).map((e) => e.action).reverse(); // trail is newest-first
const loopStep = (r: { plan: { label: string; detail?: string }[] }) => r.plan.find((p) => p.label === "Gemini tool loop");

beforeEach(() => {
  gen.mockReset();
  sent.length = 0;
  fail.contract = 0;
  setVertexEnv();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  clearVertexEnv();
});

describe("Gemini function-calling loop", () => {
  it("runs the tools Gemini chose, in the order it chose, and answers each call", async () => {
    // Deliberately not the fixed-chain order (audit, vendor, contract).
    script(
      calls(["check_contract_renewal", { contractId: "CNT-104" }]),
      calls(["compute_audit_findings", A]),
      calls(["draft_vendor_email", A]),
      say("Review complete.")
    );
    const { runFlow, audit } = await load();
    const r = await runFlow(CMD);

    expect(toolEntries(audit, r.referenceId)).toEqual(["tool_contract_check", "tool_audit_check", "tool_vendor_followup"]);
    expect(loopStep(r)?.detail).toBe("Gemini chose: check_contract_renewal, compute_audit_findings, draft_vendor_email (4 turns)");
    expect(r.engineLabel).toBe("Vertex AI Gemini (gemini-3.8-flash)");
    // Figures still come from the verified functions, not the model.
    expect(r.requiresApproval).toBe(true);
    expect(r.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0)).toBe(8600);
    expect(r.summary).toContain("₹8,600");
    // Each model turn was answered with a functionResponse for that call.
    const last = sent[sent.length - 1].contents;
    const answered = last.flatMap((c) => c.parts).filter((p) => p.functionResponse).map((p) => (p.functionResponse as { name: string }).name);
    expect(answered).toEqual(["check_contract_renewal", "compute_audit_findings", "draft_vendor_email"]);
    // Per-turn latency and token counts are on the audit trail.
    const turn = audit.listEntries().findLast((e) => e.referenceId === r.referenceId && e.action === "gemini_tool_turn");
    expect(turn?.detail).toMatch(/Gemini turn 1 .* ms, tokens in 120 \/ out 8\)/);
  });

  it("handles a multi-step plan with parallel calls, repeats, and a refused unknown tool", async () => {
    script(
      calls(["lookup_invoice", { invoiceId: "INV-4821" }], ["lookup_contract", { contractId: "CNT-104" }], ["search_policy_docs", { query: "14 day overdue follow-up" }]),
      calls(["compute_audit_findings", A], ["post_ledger_entry", { amountInr: "8600" }]),
      calls(["compute_audit_findings", A], ["draft_vendor_email", A], ["check_contract_renewal", { contractId: "CNT-104" }]),
      say("Done.")
    );
    const { runFlow, audit, ledger } = await load();
    const ledgerBefore = ledger.listEntries().length;
    const r = await runFlow(CMD);

    const replies = sent[sent.length - 1].contents.filter((c) => c.parts.some((p) => p.functionResponse));
    expect(replies.map((c) => c.parts.length)).toEqual([3, 2, 3]); // every parallel call answered together
    const unknown = replies[1].parts[1].functionResponse as { name: string; response: { status: string; retryable: boolean; message: string } };
    expect(unknown.name).toBe("post_ledger_entry");
    expect(unknown.response).toMatchObject({ status: "error", retryable: false });
    expect(unknown.response.message).toContain("Unknown tool");
    // A repeated tool call is answered but not re-run.
    expect(toolEntries(audit, r.referenceId).filter((a) => a === "tool_audit_check")).toHaveLength(1);
    expect(r.requiresApproval).toBe(true);
    expect(r.citations.some((c) => c.docId === "POL-VP-01")).toBe(true);
    expect(ledger.listEntries()).toHaveLength(ledgerBefore); // nothing written before approval
  });

  it("rejects out-of-scope IDs and returns a non-empty not-found status", async () => {
    script(
      calls(["compute_audit_findings", { invoiceId: "INV-4819", contractId: "CNT-104" }]),
      say("Done.")
    );
    const { runFlow, audit } = await load();
    const r = await runFlow(CMD);
    const resp = sent[1].contents.at(-1)!.parts[0].functionResponse as { response: { status: string; message: string; retryable: boolean } };
    expect(resp.response).toMatchObject({ status: "error", retryable: true });
    expect(resp.response.message).toContain("not part of this request");
    // The wrong invoice was never audited; the fixed chain completed the review.
    expect(r.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0)).toBe(8600);
    expect(audit.listEntries().filter((e) => e.referenceId === r.referenceId && e.action === "tool_audit_check")).toHaveLength(1);

    script(calls(["lookup_contract", { contractId: "CNT-999" }]), say("Done."));
    const { runFullCycle } = await load();
    await runFullCycle(CMD, "INV-4821", "CNT-999", "S", "VRB-CYC-NF", Date.now());
    const nf = sent.at(-1)!.contents.at(-1)!.parts[0].functionResponse as { response: { status: string; message: string } };
    expect(nf.response.status).toBe("not_found");
    expect(nf.response.message).toBeTruthy();
  });

  it("stops at the turn cap and finishes the review with the fixed chain", async () => {
    script(calls(["lookup_invoice", { invoiceId: "INV-4821" }])); // never stops calling
    const { runFlow } = await load();
    const r = await runFlow(CMD);
    expect(gen.mock.calls.filter(([a]) => typeof a.contents !== "string")).toHaveLength(6);
    expect(loopStep(r)?.detail).toContain("turn cap reached");
    expect(loopStep(r)?.detail).toContain("fixed chain ran: audit, vendor, contract");
    expect(r.requiresApproval).toBe(true);
  });

  it("reports a tool failure to Gemini, then completes the failed step on the fixed chain", async () => {
    fail.contract = 1;
    script(
      calls(["check_contract_renewal", { contractId: "CNT-104" }], ["compute_audit_findings", A]),
      calls(["draft_vendor_email", A]),
      say("Done.")
    );
    const { runFlow } = await load();
    const r = await runFlow(CMD);
    const first = sent[1].contents.at(-1)!.parts[0].functionResponse as { response: { status: string; message: string; retryable: boolean } };
    expect(first.response).toEqual({ status: "error", message: "boom", retryable: true });
    expect(loopStep(r)?.detail).toContain("fixed chain ran: contract");
    expect(r.requiresApproval).toBe(true); // recovered: nothing missing
  });

  it("a step that keeps failing leaves an incomplete result that is not approvable", async () => {
    fail.contract = 99;
    script(calls(["check_contract_renewal", { contractId: "CNT-104" }]), say("Done."));
    const { runFlow, getPending } = await load();
    const r = await runFlow(CMD);
    expect(r.requiresApproval).toBe(false);
    expect(r.flowLabel).toContain("contract check");
    expect(getPending(r.referenceId)).toBeUndefined();
  });

  it("falls back to the fixed chain with the honest label when the key is down (HTTP 402)", async () => {
    gen.mockRejectedValue(Object.assign(new Error("HTTP 402: prepayment credits depleted"), { status: 402 }));
    const { runFlow, audit } = await load();
    const r = await runFlow(CMD);
    expect(r.flow).toBe("full-cycle"); // rule classifier took over
    expect(r.engine).toBe("demo-mock");
    expect(r.engineLabel).toBe("Demo engine, Gemini unavailable, on-device fallback");
    expect(loopStep(r)?.detail).toContain("Gemini tool loop unavailable (");
    expect(loopStep(r)?.detail).toContain("402");
    expect(loopStep(r)?.detail).toContain("fixed chain ran: audit, vendor, contract");
    expect(r.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0)).toBe(8600);
    expect(audit.listEntries().some((e) => e.referenceId === r.referenceId && e.action === "gemini_loop_unavailable")).toBe(true);
  });

  it("falls back when the loop times out", async () => {
    vi.useFakeTimers();
    // The planner never answers; classify and draft calls still do.
    gen.mockImplementation((arg: unknown) => (typeof (arg as { contents: unknown }).contents === "string" ? Promise.resolve(say("{}")) : new Promise(() => {})));
    const { runFullCycle } = await load();
    const p = runFullCycle(CMD, "INV-4821", "CNT-104", "S", "VRB-CYC-TO", Date.now());
    await vi.advanceTimersByTimeAsync(25_000);
    const r = await p;
    vi.useRealTimers();
    expect(loopStep(r)?.detail).toContain("timed out");
    expect(r.requiresApproval).toBe(true);
  });

  it("never calls Gemini and adds no loop step when there is no key", async () => {
    clearVertexEnv();
    const { runFlow } = await load();
    const r = await runFlow(CMD);
    expect(gen).not.toHaveBeenCalled();
    expect(loopStep(r)).toBeUndefined();
    expect(r.engineLabel).toBe("Demo engine, configure Vertex AI for live Gemini");
  });
});

describe("approval gate with the loop", () => {
  const plan = () =>
    script(calls(["compute_audit_findings", A], ["draft_vendor_email", A], ["check_contract_renewal", { contractId: "CNT-104" }]), say("Done."));

  it("writes nothing until approved, and a rejection writes nothing", async () => {
    plan();
    const { runFlow, executeApproval, ledger } = await load();
    const before = ledger.listEntries().length;
    const r = await runFlow(CMD);
    expect(ledger.listEntries()).toHaveLength(before);
    const rej = executeApproval(r.referenceId, "rejected");
    expect(rej.ok).toBe(true);
    expect(ledger.listEntries()).toHaveLength(before);
  });

  it("posts the chain only on approval", async () => {
    plan();
    const { runFlow, executeApproval, ledger } = await load();
    const before = ledger.listEntries().length;
    const r = await runFlow(CMD);
    executeApproval(r.referenceId, "approved");
    expect(ledger.listEntries()).toHaveLength(before + 3);
  });
});
