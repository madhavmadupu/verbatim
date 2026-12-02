// P0-9 daily cap: the counter logic, and the honest demo fallback once it is reached.
// The SDK is mocked; the real API is never called.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const gen = vi.hoisted(() => vi.fn());
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: gen };
    }
  },
}));

async function load() {
  vi.resetModules();
  return { cap: await import("../src/lib/cap"), gem: await import("../src/lib/gemini") };
}

beforeEach(() => {
  gen.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_DAILY_CAP;
});

describe("daily cap logic", () => {
  it("allows exactly the configured number of steps, then refuses", async () => {
    process.env.GEMINI_DAILY_CAP = "2";
    const { cap } = await load();
    expect([cap.takeGeminiStep(), cap.takeGeminiStep(), cap.takeGeminiStep()]).toEqual([true, true, false]);
    expect(cap.capReached()).toBe(true);
  });

  it("resets on the next UTC day", async () => {
    process.env.GEMINI_DAILY_CAP = "1";
    const { cap } = await load();
    const d1 = new Date("2026-12-02T10:00:00Z");
    expect(cap.takeGeminiStep(d1)).toBe(true);
    expect(cap.takeGeminiStep(d1)).toBe(false);
    expect(cap.takeGeminiStep(new Date("2026-12-03T00:00:01Z"))).toBe(true);
  });

  it("uses the default for unset, blank or invalid values; 0 turns Gemini off", async () => {
    const { cap } = await load();
    const def = cap.dailyCap();
    expect(def).toBeGreaterThan(0);
    for (const v of ["", "  ", "abc", "-5", "1.5"]) {
      process.env.GEMINI_DAILY_CAP = v;
      expect(cap.dailyCap()).toBe(def);
    }
    process.env.GEMINI_DAILY_CAP = "0";
    expect(cap.dailyCap()).toBe(0);
    expect(cap.takeGeminiStep()).toBe(false);
  });
});

describe("cap reached falls back to the labelled demo engine", () => {
  it("classify and draft use the demo engine, label the cap, and never call Gemini", async () => {
    process.env.GEMINI_API_KEY = "test-key";
    process.env.GEMINI_DAILY_CAP = "0";
    const { gem } = await load();
    const c = await gem.classifyIntent("Please verify invoice INV-4821 against contract CNT-104");
    expect(c.flow).toBe("audit-check");
    expect(c.engine).toBe("demo-mock");
    expect(gem.labelFor(c.engine!, c.fallbackReason)).toBe("Demo engine, daily Gemini cap reached, on-device fallback");
    const d = await gem.draftWithGemini("email", "ctx", "fallback text");
    expect(d).toMatchObject({ text: "fallback text", engine: "demo-mock" });
    expect(gem.labelFor(d.engine, d.fallbackReason)).toContain("daily Gemini cap reached");
    expect(gen).not.toHaveBeenCalled();
    expect(gem.geminiAvailable()).toBe(false);
  });

  it("steps under the cap still use Gemini, then the next one falls back", async () => {
    process.env.GEMINI_API_KEY = "test-key";
    process.env.GEMINI_DAILY_CAP = "1";
    gen.mockResolvedValue({ response: { text: () => "drafted by gemini" } });
    const { gem } = await load();
    expect((await gem.draftWithGemini("log", "ctx", "fb")).engine).toBe("gemini-text");
    expect((await gem.draftWithGemini("log", "ctx", "fb")).engine).toBe("demo-mock");
    expect(gen).toHaveBeenCalledTimes(1);
  });

  it("no key set keeps the original no-key label, not the cap label", async () => {
    const { gem } = await load();
    const d = await gem.draftWithGemini("log", "ctx", "fb");
    expect(gem.labelFor(d.engine, d.fallbackReason)).toBe("Demo engine, set GEMINI_API_KEY for live Gemini");
  });
});

describe("P1-5 ledger panel", () => {
  it("renders an empty-state ledger panel before any approval", async () => {
    const Home = (await import("../src/app/page")).default;
    const html = renderToStaticMarkup(createElement(Home));
    expect(html).toContain("<h2>Ledger</h2>");
    expect(html).toContain("No ledger entries yet");
  });
});
