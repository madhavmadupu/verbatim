// Vertex AI configuration: constructor options, accepted formats, and the demo fallback
// for missing or invalid config. The SDK is mocked; Google is never contacted.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setVertexEnv, setApiKeyEnv, clearVertexEnv, SA, API_KEY } from "./vertex-env";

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

  it("API-key mode: Vertex client from GEMINI_API_KEY with project and global location, no service-account auth", async () => {
    setApiKeyEnv();
    const g = await load();
    expect(g.activeEngine()).toBe("gemini-text");
    expect(g.engineLabel()).toBe("Vertex AI Gemini (gemini-3.8-flash)");
    expect(ctor.mock.calls[0][0]).toEqual({ vertexai: true, project: "test-project", location: "global", apiKey: API_KEY });
  });

  it("API-key mode honours GOOGLE_CLOUD_LOCATION", async () => {
    setApiKeyEnv();
    process.env.GOOGLE_CLOUD_LOCATION = "us-central1";
    await load().then((g) => g.getClient());
    expect(ctor.mock.calls[0][0]).toMatchObject({ location: "us-central1", apiKey: API_KEY });
  });

  it("precedence: a service-account JSON wins over GEMINI_API_KEY and the two are never mixed", async () => {
    setApiKeyEnv();
    setVertexEnv();
    (await load()).geminiConfigured();
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(ctor.mock.calls[0][0]).toMatchObject({ googleAuthOptions: { credentials: SA } });
    expect(ctor.mock.calls[0][0]).not.toHaveProperty("apiKey");
  });

  it("an invalid service-account JSON does not silently fall through to the API key", async () => {
    setApiKeyEnv();
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = "{not json";
    const g = await load();
    expect(g.geminiConfigured()).toBe(false);
    expect(ctor).not.toHaveBeenCalled();
  });

  it("an API key without GOOGLE_CLOUD_PROJECT is demo, and nothing logged contains the key", async () => {
    setApiKeyEnv();
    delete process.env.GOOGLE_CLOUD_PROJECT;
    const g = await load();
    expect(g.geminiConfigured()).toBe(false);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(API_KEY);
  });

  it("a constructor that throws falls back to demo instead of crashing", async () => {
    setApiKeyEnv();
    ctor.mockImplementation(() => {
      throw new Error("boom");
    });
    const g = await load();
    expect(g.geminiConfigured()).toBe(false);
    expect(g.getClient()).toBeNull();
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
    ["project only", () => { process.env.GOOGLE_CLOUD_PROJECT = "test-project"; }],
    ["blank API key", () => { setApiKeyEnv(); process.env.GEMINI_API_KEY = "   "; }],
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
