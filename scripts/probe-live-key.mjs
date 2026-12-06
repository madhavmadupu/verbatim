// Live probe against Vertex AI. Never prints credentials.
//   direct mode (same env and precedence as src/lib/gemini.ts: GOOGLE_CLOUD_PROJECT plus GOOGLE_SERVICE_ACCOUNT_JSON (JSON or base64) if set,
//     else GEMINI_API_KEY used as a Vertex AI API key; GOOGLE_CLOUD_LOCATION optional, default global): classifies 4 fixtures + 1 Hinglish, drafts one finding.
//     CLASSIFY_MODEL / DRAFT_MODEL override the pins (defaults: the new pins).
//   site mode (no key, or PROBE_SITE=<url>): POSTs the same transcripts to <site>/api/agent.
//     Proves Gemini serving vs fallback; CANNOT prove the serving model ID (label is config-based).
import { GoogleGenAI } from "@google/genai";

const FIXTURES = [
  ["audit-check", "verify invoice INV-4821 against the contract"],
  ["vendor-followup", "Chase the vendor on pending invoice INV-4821 and draft the email"],
  ["contracting", "Pull the payment terms from contract CNT-104 and log the renewal date"],
  ["full-cycle", "Do the full check on invoice INV-4821: audit it, chase the vendor and check the renewal"],
  ["hinglish-noisy", "verify invoice INV-48... arre 4821"],
];
const CONTEXT = `Invoice INV-4821 (Vendor: synthetic seed) bills Rs. 1,60,598. Contract CNT-104 rate: Rs. 7,500 per unit lower than billed (rate over-billing Rs. 7,500). Duplicate line item Rs. 1,100. Total disputed Rs. 8,600.`;
const site = process.env.PROBE_SITE || (process.env.GOOGLE_CLOUD_PROJECT && (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || process.env.GEMINI_API_KEY) ? "" : "https://verbatim-mu-liart.vercel.app");

const row = (r) => console.log(JSON.stringify(r));

async function direct() {
  const classifyModel = process.env.CLASSIFY_MODEL || "gemini-3.5-flash-lite";
  const draftModel = process.env.DRAFT_MODEL || "gemini-3.8-flash";
  console.log(`MODE direct | classify=${classifyModel} draft=${draftModel}`);
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const base = { vertexai: true, project: process.env.GOOGLE_CLOUD_PROJECT, location: process.env.GOOGLE_CLOUD_LOCATION || "global" };
  const g = new GoogleGenAI(
    raw
      ? { ...base, googleAuthOptions: { credentials: JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8")), scopes: "https://www.googleapis.com/auth/cloud-platform" } }
      : { ...base, apiKey: process.env.GEMINI_API_KEY.trim() }
  );
  const call = async (what, requested, prompt, config) => {
    const t = Date.now();
    try {
      const r = await g.models.generateContent({ model: requested, contents: prompt, config });
      const answered = r.modelVersion ?? requested;
      row({ what, requested, answeredModel: answered, answeredSource: r.modelVersion ? "response.modelVersion" : "requested model ID (modelVersion absent)", usage: r.usageMetadata ?? null, ms: Date.now() - t, error: null });
    } catch (e) {
      row({ what, requested, ms: Date.now() - t, error: String(e?.message ?? e).slice(0, 300), status: e?.status ?? null });
    }
  };
  for (const [flow, text] of FIXTURES) {
    await call(`classify:${flow}`, classifyModel,
      `Classify into one flow: audit-check, vendor-followup, contracting, full-cycle, unknown.\nInstruction: "${text}"\nReply JSON only: {"flow":"...","confidence":0.0-1.0,"reason":"..."}`,
      /^gemini-3/.test(classifyModel) ? { thinkingConfig: { thinkingLevel: "LOW" } } : undefined);
  }
  await call("draft:finding", draftModel, `You are Verbatim, an audit assistant. Write a concise audit finding (max 120 words) from this grounded context. State only facts present in the context, with amounts. Context:\n${CONTEXT}`);
}

async function viaSite() {
  console.log(`MODE live-site | ${site}/api/agent`);
  const g = await fetch(`${site}/api/agent`);
  console.log("GET", g.status, (await g.text()).slice(0, 400));
  for (const [flow, text] of FIXTURES) {
    const t = Date.now();
    try {
      const res = await fetch(`${site}/api/agent`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transcript: text }) });
      const j = await res.json().catch(() => ({}));
      row({ fixture: flow, http: res.status, flow: j.flow, engine: j.engine, engineLabel: j.engineLabel, fallbackReason: j.fallbackReason ?? "(not exposed in response)", draftKind: j.draft?.kind, ms: Date.now() - t });
    } catch (e) {
      row({ fixture: flow, error: String(e?.message ?? e), ms: Date.now() - t });
    }
  }
}

await (site ? viaSite() : direct());
