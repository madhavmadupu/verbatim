// Vertex AI configuration: constructor options, accepted formats, and the demo fallback
// for missing or invalid config. The SDK is mocked; Google is never contacted.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setVertexEnv, setApiKeyEnv, setOidcEnv, clearVertexEnv, SA, API_KEY, OIDC_ENV } from "./vertex-env";

const ctor = vi.hoisted(() => vi.fn());
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    constructor(opts: unknown) {
      ctor(opts);
    }
    models = { generateContent: vi.fn() };
  },
}));

const fromJSON = vi.hoisted(() => vi.fn());
vi.mock("google-auth-library", () => ({ ExternalAccountClient: { fromJSON } }));
const oidcToken = vi.hoisted(() => vi.fn());
vi.mock("@vercel/oidc", () => ({ getVercelOidcToken: oidcToken }));

const load = () => {
  vi.resetModules();
  return import("../src/lib/gemini");
};

beforeEach(() => {
  ctor.mockReset();
  fromJSON.mockReset();
  fromJSON.mockImplementation(() => ({}));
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

  it("OIDC: all four vars build an external-account client and pass it as authClient, no key or API key", async () => {
    setOidcEnv();
    oidcToken.mockResolvedValue("vercel-jwt");
    const g = await load();
    expect(g.activeEngine()).toBe("gemini-text");
    expect(g.engineLabel()).toBe("Vertex AI Gemini (gemini-3.8-flash)");
    const cfg = fromJSON.mock.calls[0][0];
    expect(cfg).toMatchObject({
      type: "external_account",
      audience: "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/vercel/providers/vercel-production",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: "https://sts.googleapis.com/v1/token",
      service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${OIDC_ENV.GCP_SERVICE_ACCOUNT_EMAIL}:generateAccessToken`,
    });
    expect(await cfg.subject_token_supplier.getSubjectToken()).toBe("vercel-jwt");
    const opts = ctor.mock.calls[0][0];
    expect(opts).toMatchObject({ vertexai: true, project: "test-project", location: "global" });
    expect(opts.googleAuthOptions.authClient).toBe(fromJSON.mock.results[0].value);
    expect(opts.googleAuthOptions).not.toHaveProperty("credentials");
    expect(opts).not.toHaveProperty("apiKey");
  });

  it("OIDC wins over both a service-account JSON and an API key", async () => {
    setApiKeyEnv();
    setVertexEnv();
    setOidcEnv();
    (await load()).geminiConfigured();
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(ctor.mock.calls[0][0].googleAuthOptions).toHaveProperty("authClient");
    expect(ctor.mock.calls[0][0].googleAuthOptions).not.toHaveProperty("credentials");
    expect(ctor.mock.calls[0][0]).not.toHaveProperty("apiKey");
  });

  it.each(Object.keys(OIDC_ENV))("partial OIDC config (%s missing) falls back to demo, never to a key", async (missing) => {
    setApiKeyEnv();
    setVertexEnv();
    setOidcEnv();
    delete process.env[missing];
    const g = await load();
    expect(g.geminiConfigured()).toBe(false);
    expect(g.engineLabel()).toBe("Demo engine, configure Vertex AI for live Gemini");
    expect(ctor).not.toHaveBeenCalled();
  });

  it.each([
    ["non-numeric project number", { GCP_PROJECT_NUMBER: "my-project" }],
    ["bad pool id", { GCP_WORKLOAD_IDENTITY_POOL_ID: "Bad Pool" }],
    ["bad service account email", { GCP_SERVICE_ACCOUNT_EMAIL: "someone@gmail.com" }],
    ["blank value", { GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: "  " }],
  ])("invalid OIDC config (%s) falls back to demo", async (_n, bad) => {
    setApiKeyEnv();
    setOidcEnv();
    Object.assign(process.env, bad);
    const g = await load();
    expect(g.geminiConfigured()).toBe(false);
    expect(ctor).not.toHaveBeenCalled();
  });

  it("OIDC without GOOGLE_CLOUD_PROJECT, or when the auth library rejects the config, is demo", async () => {
    setOidcEnv();
    delete process.env.GOOGLE_CLOUD_PROJECT;
    expect((await load()).geminiConfigured()).toBe(false);
    setOidcEnv();
    fromJSON.mockReturnValue(null);
    expect((await load()).geminiConfigured()).toBe(false);
    expect(ctor).not.toHaveBeenCalled();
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
