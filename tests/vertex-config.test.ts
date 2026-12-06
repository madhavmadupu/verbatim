// Vertex AI configuration: constructor options, accepted formats, and the demo fallback
// for missing or invalid config. The SDK is mocked; Google is never contacted.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setVertexEnv, clearVertexEnv, SA } from "./vertex-env";

const ctor = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    constructor(opts: unknown) {
      ctor(opts);
    }
    models = { generateContent: vi.fn() };
  },
}));

const load = () => {
  vi.resetModules();
  return import("../src/lib/gemini");
};

beforeEach(() => {
  ctor.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  clearVertexEnv();
});

describe("Vertex AI config", () => {
  it("builds a Vertex client with the project, global location and service-account credentials", async () => {
    setVertexEnv();
    const g = await load();
    expect(g.activeEngine()).toBe("gemini-text");
    expect(g.engineLabel()).toBe("Vertex AI Gemini (gemini-3.8-flash)");
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(ctor.mock.calls[0][0]).toMatchObject({
      vertexai: true,
      project: "test-project",
      location: "global",
      googleAuthOptions: { credentials: SA },
    });
    expect(ctor.mock.calls[0][0]).not.toHaveProperty("apiKey");
  });

  it("honours GOOGLE_CLOUD_LOCATION and accepts base64 service-account JSON", async () => {
    setVertexEnv();
    process.env.GOOGLE_CLOUD_LOCATION = "us-central1";
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = Buffer.from(JSON.stringify(SA)).toString("base64");
    const g = await load();
    expect(g.geminiConfigured()).toBe(true);
    expect(ctor.mock.calls[0][0]).toMatchObject({ location: "us-central1", googleAuthOptions: { credentials: SA } });
  });

  it.each([
    ["no config at all", () => {}],
    ["no project", () => { setVertexEnv(); delete process.env.GOOGLE_CLOUD_PROJECT; }],
    ["no credentials", () => { setVertexEnv(); delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON; }],
    ["malformed JSON", () => { setVertexEnv(); process.env.GOOGLE_SERVICE_ACCOUNT_JSON = "{not json"; }],
    ["JSON without a private key", () => { setVertexEnv(); process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "x" }); }],
  ])("%s: demo engine, no client, no crash", async (_name, arrange) => {
    arrange();
    const g = await load();
    expect(g.geminiConfigured()).toBe(false);
    expect(g.activeEngine()).toBe("demo-mock");
    expect(g.engineLabel()).toBe("Demo engine, configure Vertex AI for live Gemini");
    expect(g.getClient()).toBeNull();
    const d = await g.draftWithGemini("log", "ctx", "fallback");
    expect(d).toEqual({ text: "fallback", engine: "demo-mock", fallbackReason: undefined });
    expect(ctor).not.toHaveBeenCalled();
  });
});
