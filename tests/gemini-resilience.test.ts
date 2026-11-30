// Gemini adapter resilience: timeout, retry, validation, honest fallback.
// The SDK is mocked; the real API is never called.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const gen = vi.hoisted(() => vi.fn());
const modelArgs = vi.hoisted(() => [] as { model: string; generationConfig?: Record<string, unknown> }[]);
const realBuild = vi.hoisted(() => ({ contract: null as null | ((...a: unknown[]) => unknown) }));

vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel(cfg: { model: string; generationConfig?: Record<string, unknown> }) {
      modelArgs.push(cfg);
      return { generateContent: gen };
    }
  },
}));

// Partial mock so the full-cycle isolation test can make one step throw once.
vi.mock("../src/lib/flows", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/flows")>();
  return {
    ...orig,
    buildContractingDraft: (...a: Parameters<typeof orig.buildContractingDraft>) =>
      realBuild.contract ? realBuild.contract(...a) : orig.buildContractingDraft(...a),
  };
});

const TRANSCRIPT = "Please verify invoice INV-4821 against contract CNT-104";
const reply = (text: string) => ({ response: { text: () => text } });
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

async function load() {
  vi.resetModules();
  return import("../src/lib/gemini");
}

beforeEach(() => {
  gen.mockReset();
  modelArgs.length = 0;
  realBuild.contract = null;
  process.env.GEMINI_API_KEY = "test-key";
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.GEMINI_API_KEY;
});

describe("classifyIntent resilience", () => {
  it("uses a valid Gemini response", async () => {
    gen.mockResolvedValue(reply('```json\n{"flow":"vendor-followup","confidence":0.9,"reason":"chase"}\n```'));
    const { classifyIntent } = await load();
    const r = await classifyIntent(TRANSCRIPT);
    expect(r.flow).toBe("vendor-followup");
    expect(r.engine).toBe("gemini-text");
    expect(r.fallbackReason).toBeUndefined();
    expect(r.invoiceId).toBe("INV-4821");
  });

  it("times out after 15s, aborts the request and falls back to rules", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    gen.mockImplementation((_p: string, opts?: { signal?: AbortSignal }) => {
      signal = opts?.signal;
      return new Promise(() => {}); // never resolves
    });
    const { classifyIntent } = await load();
    const p = classifyIntent(TRANSCRIPT);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    const r = await p;
    expect(signal?.aborted).toBe(true);
    expect(r.engine).toBe("demo-mock");
    expect(r.flow).toBe("audit-check");
    expect(r.fallbackReason).toBe("Gemini classify timed out after 15s; used rule classifier");
  });

  it("retries once on 429 then uses Gemini", async () => {
    gen
      .mockRejectedValueOnce(httpError(429))
      .mockResolvedValueOnce(reply('{"flow":"contracting","confidence":0.8,"reason":"terms"}'));
    const { classifyIntent } = await load();
    const r = await classifyIntent(TRANSCRIPT);
    expect(gen).toHaveBeenCalledTimes(2);
    expect(r.engine).toBe("gemini-text");
    expect(r.flow).toBe("contracting");
  });

  it("falls back after 429 twice (one retry only)", async () => {
    gen.mockRejectedValue(httpError(429));
    const { classifyIntent } = await load();
    const r = await classifyIntent(TRANSCRIPT);
    expect(gen).toHaveBeenCalledTimes(2);
    expect(r.engine).toBe("demo-mock");
    expect(r.flow).toBe("audit-check");
    expect(r.fallbackReason).toContain("used rule classifier");
  });

  it("falls back on invalid JSON", async () => {
    gen.mockResolvedValue(reply("not json at all"));
    const { classifyIntent } = await load();
    const r = await classifyIntent(TRANSCRIPT);
    expect(r.engine).toBe("demo-mock");
    expect(r.flow).toBe("audit-check");
    expect(r.fallbackReason).toBeTruthy();
  });

  it("never returns an unknown flow value from Gemini", async () => {
    gen.mockResolvedValue(reply('{"flow":"something-else","confidence":0.9,"reason":"x"}'));
    const { classifyIntent } = await load();
    const r = await classifyIntent(TRANSCRIPT);
    expect(r.flow).not.toBe("something-else");
    expect(r.flow).toBe("audit-check");
    expect(r.engine).toBe("demo-mock");
  });

  it("falls back when confidence is not a finite number", async () => {
    gen.mockResolvedValue(reply('{"flow":"audit-check","confidence":"high","reason":"x"}'));
    const { classifyIntent } = await load();
    expect((await classifyIntent(TRANSCRIPT)).engine).toBe("demo-mock");
  });

  it("falls back on a network error without retrying", async () => {
    gen.mockRejectedValue(new TypeError("fetch failed"));
    const { classifyIntent } = await load();
    const r = await classifyIntent(TRANSCRIPT);
    expect(gen).toHaveBeenCalledTimes(1);
    expect(r.engine).toBe("demo-mock");
    expect(r.fallbackReason).toContain("fetch failed");
  });
});

describe("draftWithGemini resilience", () => {
  it("uses Gemini text when valid", async () => {
    gen.mockResolvedValue(reply("  INV-4821: 8600 rupees disputed.  "));
    const { draftWithGemini } = await load();
    const r = await draftWithGemini("finding", "ctx", "fallback text");
    expect(r).toEqual({ text: "INV-4821: 8600 rupees disputed.", engine: "gemini-text" });
  });

  it("times out after 20s and returns the deterministic draft", async () => {
    vi.useFakeTimers();
    gen.mockImplementation(() => new Promise(() => {}));
    const { draftWithGemini } = await load();
    const p = draftWithGemini("email", "ctx", "fallback text");
    await vi.advanceTimersByTimeAsync(20_001);
    const r = await p;
    expect(r.text).toBe("fallback text");
    expect(r.engine).toBe("demo-mock");
    expect(r.fallbackReason).toBe("Gemini draft timed out after 20s; used deterministic draft");
  });

  it("falls back on 503 after one retry", async () => {
    gen.mockRejectedValue(httpError(503));
    const { draftWithGemini } = await load();
    const r = await draftWithGemini("log", "ctx", "fallback text");
    expect(gen).toHaveBeenCalledTimes(2);
    expect(r.engine).toBe("demo-mock");
  });
});

describe("labelFor", () => {
  it("reports the engine that actually ran", async () => {
    const { labelFor } = await load();
    expect(labelFor("gemini-text")).toBe("Gemini (gemini-3.8-flash)");
    expect(labelFor("gemini-text", undefined, "gemini-3.5-flash-lite")).toBe("Gemini (gemini-3.5-flash-lite)");
    expect(labelFor("demo-mock", "timed out")).toBe("Demo engine — Gemini unavailable, on-device fallback");
  });
});

const noLongerAvailable = () =>
  Object.assign(new Error("models/gemini-3.8-flash is no longer available to new users"), { status: 404 });

describe("model pins and 404 handling", () => {
  it("classifies on flash-lite with LOW thinking, drafts on 3.8-flash with default thinking", async () => {
    gen.mockResolvedValue(reply('{"flow":"audit-check","confidence":0.9,"reason":"x"}'));
    const { classifyIntent, draftWithGemini } = await load();
    await classifyIntent(TRANSCRIPT);
    await draftWithGemini("finding", "ctx", "fallback");
    expect(modelArgs[0].model).toBe("gemini-3.5-flash-lite");
    expect(modelArgs[0].generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "LOW" } });
    expect(modelArgs[1].model).toBe("gemini-3.8-flash");
    expect(modelArgs[1].generationConfig).toBeUndefined();
  });

  it("a 404 model-no-longer-available falls back with the demo label, never a Gemini label", async () => {
    gen.mockRejectedValue(noLongerAvailable());
    vi.resetModules();
    const { runFlow } = await import("../src/lib/flows");
    const r = await runFlow(TRANSCRIPT);
    expect(r.engine).toBe("demo-mock");
    expect(r.engineLabel).toBe("Demo engine — Gemini unavailable, on-device fallback");
    expect(r.engineLabel).not.toMatch(/^Gemini \(/);
    expect(gen).toHaveBeenCalledTimes(2); // classify + draft, no retry on 404
  });

  it("an unrecognised instruction after a classify failure is not labelled as Gemini", async () => {
    gen.mockRejectedValue(noLongerAvailable());
    vi.resetModules();
    const { runFlow } = await import("../src/lib/flows");
    const r = await runFlow("hello there");
    expect(r.flow).toBe("unknown");
    expect(r.engineLabel).toBe("Demo engine — Gemini unavailable, on-device fallback");
  });
});

describe("liveProbe", () => {
  it("names the models that answered, and caches for 60 s", async () => {
    gen.mockResolvedValue({ response: { modelVersion: "gemini-3.8-flash-001" } });
    const { liveProbe } = await load();
    const a = await liveProbe();
    expect(a.ok).toBe(true);
    expect(a.label).toBe("Gemini (gemini-3.8-flash-001 + gemini-3.8-flash-001)");
    expect(a.models[0].answeredFrom).toBe("response.modelVersion");
    expect(await liveProbe()).toBe(a);
    expect(gen).toHaveBeenCalledTimes(2); // one per pinned model, second call cached
  });

  it("falls back to the requested ID when the response carries no modelVersion, and says so", async () => {
    gen.mockResolvedValue({ response: {} });
    const { liveProbe } = await load();
    const a = await liveProbe();
    expect(a.label).toBe("Gemini (gemini-3.5-flash-lite + gemini-3.8-flash)");
    expect(a.models[1].answeredFrom).toBe("requested model ID");
  });

  it("degrades to the demo label on a 404, with the error recorded", async () => {
    gen.mockRejectedValue(noLongerAvailable());
    const { liveProbe } = await load();
    const a = await liveProbe();
    expect(a.ok).toBe(false);
    expect(a.label).toBe("Demo engine — Gemini unavailable, on-device fallback");
    expect(a.models[0].error).toContain("HTTP 404");
  });

  it("is demo without a key", async () => {
    delete process.env.GEMINI_API_KEY;
    const { liveProbe } = await load();
    expect((await liveProbe()).label).toBe("Demo engine — set GEMINI_API_KEY for live Gemini");
    expect(gen).not.toHaveBeenCalled();
  });
});

describe("runFullCycle step isolation", () => {
  it("names the failed step, keeps completed ones, and executes nothing", async () => {
    delete process.env.GEMINI_API_KEY;
    realBuild.contract = () => {
      throw new Error("boom");
    };
    vi.resetModules();
    const { runFullCycle } = await import("../src/lib/orchestration");
    const { listEntries } = await import("../src/lib/audit");
    const ref = "VRB-FUL-2026-9901";
    const r = await runFullCycle(TRANSCRIPT, "INV-4821", "CNT-104", "SES-R1", ref, Date.now());

    expect(r.requiresApproval).toBe(false);
    expect(r.draft.body).toBe("");
    expect(r.flowLabel).toContain("contract check");
    expect(r.summary).toContain("incomplete");
    expect(r.summary).toContain("Nothing executed");
    expect(r.findings.some((f) => f.amountInr === 7500)).toBe(true); // audit step kept
    const actions = listEntries().filter((e) => e.referenceId === ref).map((e) => e.action);
    expect(actions).toContain("tool_audit_check");
    expect(actions).toContain("tool_vendor_followup");
    expect(actions).toContain("tool_contract_check_failed");
    expect(actions).not.toContain("tool_contract_check");
    expect(actions).not.toContain("flow_executed_pending_approval");
  });
});
