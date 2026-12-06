// Verbatim — Gemini adapter layer.
// Two engines, one interface:
//   * "gemini-text" — Gemini on Vertex AI when GOOGLE_CLOUD_PROJECT plus Vercel OIDC
//     federation, GOOGLE_SERVICE_ACCOUNT_JSON or GEMINI_API_KEY is valid (see vertexClient):
//     CLASSIFY_MODEL for intent classification, DRAFT_MODEL for drafting,
//     with retrieved context injected.
//   * "demo-mock"  — deterministic on-device engine used when Vertex AI is
//     not configured, invalid, or failing. It performs the same tool calls (retrieval, rate
//     comparison, drafting) with transparent rules. The UI always shows
//     which engine is running; nothing is ever presented as Gemini
//     output when it is mock output.
//
// live.ts holds a typed Gemini Live adapter that is NOT wired in; the demo
// voice path uses the browser Web Speech API + this text adapter.

import { GoogleGenAI, type GenerateContentConfig, type ThinkingLevel } from "@google/genai";
import { ExternalAccountClient } from "google-auth-library";
import { CAP_REASON, capReached, takeGeminiStep } from "./cap";

export type Engine = "gemini-text" | "demo-mock";

export function activeEngine(): Engine {
  return vertexClient() ? "gemini-text" : "demo-mock";
}

export const CLASSIFY_MODEL = "gemini-3.5-flash-lite";
export const DRAFT_MODEL = "gemini-3.8-flash";

/** Config-based label for the given call's model (not a live result; see liveProbe). */
export function engineLabel(model: string = DRAFT_MODEL): string {
  return activeEngine() === "gemini-text"
    ? `Vertex AI Gemini (${model})`
    : DEMO_UNCONFIGURED;
}

const DEMO_UNCONFIGURED = "Demo engine, configure Vertex AI for live Gemini";

// Vertex AI client from env, memoised per env fingerprint (null when missing or invalid).
// Both modes need GOOGLE_CLOUD_PROJECT; location defaults to "global". Precedence, never mixed:
//   1. Any GCP_* OIDC var set -> Vercel OIDC workload identity federation; all four must be set and valid,
//      otherwise demo engine (a weaker credential is never used instead).
//   2. else GOOGLE_SERVICE_ACCOUNT_JSON set -> service-account auth (key JSON or its base64); must be valid.
//   3. else GEMINI_API_KEY set -> Vertex AI API-key auth (the key is sent to Vertex, not the Gemini Developer API).
//   4. else demo engine.
const OIDC_VARS = ["GCP_PROJECT_NUMBER", "GCP_WORKLOAD_IDENTITY_POOL_ID", "GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID", "GCP_SERVICE_ACCOUNT_EMAIL"] as const;

// Token exchange is lazy: nothing is fetched until the first Vertex call, and failures surface there (-> labelled demo fallback).
function oidcAuthClient(v: Record<(typeof OIDC_VARS)[number], string | undefined>) {
  const [num, pool, provider, email] = OIDC_VARS.map((k) => v[k]?.trim() ?? "");
  if (!/^\d+$/.test(num) || !/^[a-z0-9-]+$/.test(pool) || !/^[a-z0-9-]+$/.test(provider) || !/^[\w.-]+@[\w.-]+\.gserviceaccount\.com$/.test(email)) throw new Error("oidc config");
  const client = ExternalAccountClient.fromJSON({
    type: "external_account",
    audience: `//iam.googleapis.com/projects/${num}/locations/global/workloadIdentityPools/${pool}/providers/${provider}`,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${email}:generateAccessToken`,
    subject_token_supplier: { getSubjectToken: async () => (await import("@vercel/oidc")).getVercelOidcToken() },
  });
  if (!client) throw new Error("oidc client");
  client.scopes = ["https://www.googleapis.com/auth/cloud-platform"];
  return client;
}
let memo: { key: string; client: GoogleGenAI | null } | null = null;
function vertexClient(): GoogleGenAI | null {
  const { GOOGLE_CLOUD_PROJECT, GOOGLE_CLOUD_LOCATION, GOOGLE_SERVICE_ACCOUNT_JSON, GEMINI_API_KEY } = process.env;
  const project = GOOGLE_CLOUD_PROJECT?.trim();
  const location = GOOGLE_CLOUD_LOCATION?.trim() || "global";
  const raw = GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const apiKey = GEMINI_API_KEY?.trim();
  const oidc = Object.fromEntries(OIDC_VARS.map((k) => [k, process.env[k]])) as Record<(typeof OIDC_VARS)[number], string | undefined>;
  const oidcSet = OIDC_VARS.some((k) => oidc[k]?.trim());
  const key = `${project}|${location}|${raw}|${apiKey}|${OIDC_VARS.map((k) => oidc[k]).join(",")}`;
  if (memo?.key === key) return memo.client;
  let client: GoogleGenAI | null = null;
  try {
    if (!project) throw new Error("no project");
    const base = { vertexai: true, project, location };
    const scopes = "https://www.googleapis.com/auth/cloud-platform";
    if (oidcSet) {
      client = new GoogleGenAI({ ...base, googleAuthOptions: { authClient: oidcAuthClient(oidc), scopes } });
    } else if (raw) {
      const credentials = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
      if (typeof credentials?.client_email !== "string" || typeof credentials?.private_key !== "string") throw new Error("incomplete");
      client = new GoogleGenAI({ ...base, googleAuthOptions: { credentials, scopes } });
    } else if (apiKey) {
      client = new GoogleGenAI({ ...base, apiKey });
    }
  } catch {
    console.error("[gemini] Vertex AI config invalid; using demo engine"); // never logs values
  }
  memo = { key, client };
  return client;
}

/** True when Vertex AI is configured (says nothing about the daily cap). */
export const geminiConfigured = (): boolean => !!vertexClient();

/** True when Vertex AI is configured and today's cap still has room (does not count a step). */
export function geminiAvailable(): boolean {
  return geminiConfigured() && !capReached();
}

/** The client for one Gemini-backed step; null when unconfigured or once the daily cap is reached (callers use the demo engine). */
export function getClient(): GoogleGenAI | null {
  const c = vertexClient();
  return c && takeGeminiStep() ? c : null;
}

export interface IntentResult {
  flow: "audit-check" | "vendor-followup" | "contracting" | "full-cycle" | "unknown";
  invoiceId?: string;
  contractId?: string;
  confidence: number;
  reason: string;
  /** Engine that actually produced this classification. */
  engine?: Engine;
  /** Set when Gemini was attempted but we fell back to rules. */
  fallbackReason?: string;
}

// Classify runs at low thinking; drafting keeps the default.
const CLASSIFY_CONFIG: GenerateContentConfig = { thinkingConfig: { thinkingLevel: "LOW" as ThinkingLevel } };
const CLASSIFY_TIMEOUT_MS = 15_000;
const DRAFT_TIMEOUT_MS = 20_000;
const RETRY_BACKOFF_MS = 400;
const VALID_FLOWS: IntentResult["flow"][] = ["audit-check", "vendor-followup", "contracting", "full-cycle", "unknown"];

/** Per-request label from the engine that actually ran. */
export function labelFor(engine: Engine, fallbackReason?: string, model: string = DRAFT_MODEL): string {
  if (engine === "gemini-text") return `Vertex AI Gemini (${model})`;
  if (fallbackReason === CAP_REASON) return "Demo engine, daily Gemini cap reached, on-device fallback";
  return fallbackReason
    ? "Demo engine, Gemini unavailable, on-device fallback"
    : DEMO_UNCONFIGURED;
}

/** One Gemini text call bounded by a hard deadline (abort signal + race), with
 *  a single retry on 429/5xx. Throws on timeout/failure; callers fall back. */
async function generateText(
  gemini: GoogleGenAI,
  model: string,
  prompt: string,
  timeoutMs: number,
  what: string,
  config?: GenerateContentConfig
): Promise<string> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`Gemini ${what} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
  });
  const run = async (): Promise<string> => {
    // No temperature/top_k/top_p/penalties/candidate_count: model defaults only.
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await gemini.models.generateContent({ model, contents: prompt, config: { ...config, abortSignal: ac.signal } });
        return res.text ?? "";
      } catch (e) {
        const status = (e as { status?: number }).status;
        const retryable = status === 429 || (status !== undefined && status >= 500);
        if (attempt > 0 || !retryable || ac.signal.aborted) throw e;
        await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS));
      }
    }
  };
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function reasonFor(e: unknown, what: string, usedWhat: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  return /timed out/.test(msg) ? `${msg}; used ${usedWhat}` : `Gemini ${what} failed (${msg}); used ${usedWhat}`;
}

const FLOW_DESCRIPTIONS = `
- audit-check: verify an invoice against a contract, flag mismatches, partial audit check.
- vendor-followup: chase a vendor about a pending/overdue invoice, draft a follow-up email.
- contracting: pull payment terms / renewal date from a vendor contract and log them.
- full-cycle: do the complete review in one go — audit the invoice against the contract, chase the vendor about it, and check the contract renewal, all chained together under one approval.
`;

/** Classify the spoken instruction into one of the four flows. */

// --- Spoken-ID normalisation (rule-based fallback only) --------------------
// Speech recognition often returns an invoice/contract ID as words, not
// digits ("INV four eight two one", "INV chaar aath do ek",
// "CNT one zero four", "INV forty eight twenty one"). Normalise those
// spoken forms to digits BEFORE the INV/CNT regexes run, so the rest of
// the classifier (and the Gemini path's ID pass-through) sees plain IDs.

const DIGIT_WORDS: Record<string, string> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4",
  five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  // Hindi digit words (romanised, as returned by en-IN speech recognition).
  shoonya: "0", shunya: "0", ek: "1", do: "2", teen: "3",
  char: "4", chaar: "4", paanch: "5", panch: "5",
  chhah: "6", chah: "6", saat: "7", sath: "7", aath: "8", nau: "9",
};

const TENS_WORDS: Record<string, string> = {
  twenty: "20", thirty: "30", forty: "40", fifty: "50", sixty: "60",
  seventy: "70", eighty: "80", ninety: "90",
};

const UNIT_WORDS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5",
  six: "6", seven: "7", eight: "8", nine: "9",
};

/** Convert a run of spoken number tokens to digits, or null if any token
 *  is not a number word. Handles digit-by-digit ("four eight two one"),
 *  grouped tens ("forty eight twenty one" -> "4821") and plain digits. */
function spokenTokensToDigits(tokens: string[]): string | null {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i].toLowerCase();
    if (/^\d+$/.test(tok)) {
      out += tok;
      continue;
    }
    const tens = TENS_WORDS[tok];
    if (tens) {
      const next = tokens[i + 1]?.toLowerCase();
      if (next && UNIT_WORDS[next]) {
        out += tens[0] + UNIT_WORDS[next];
        i++;
      } else {
        out += tens;
      }
      continue;
    }
    if (tok === "oh") {
      out += "0"; // "four eight two oh" for ...20
      continue;
    }
    const d = DIGIT_WORDS[tok];
    if (d !== undefined) {
      out += d;
      continue;
    }
    return null;
  }
  return out;
}

function normalizeSpokenIds(transcript: string): string {
  // Devanagari digits (hi-IN recognition can return ४८२१) -> ASCII digits.
  let out = transcript.replace(/[०-९]/g, (d) => String("०१२३४५६७८९".indexOf(d)));

  // 1. INV-/CNT-prefixed spoken runs: "INV four eight two one",
  //    "INV chaar aath do ek", "CNT one zero four",
  //    "INV forty eight twenty one". The (?![A-Za-z]) guard keeps the
  //    word "invoice" itself from matching as an "inv" prefix.
  out = out.replace(
    /\b(inv|cnt)(?![A-Za-z])[-\s]*((?:[A-Za-z]+|\d+)(?:[\s-]+(?:[A-Za-z]+|\d+))*)/gi,
    (match, prefix: string) => {
      const run = match.slice(prefix.length).replace(/^[^A-Za-z0-9]+/, "");
      const tokens = run.split(/[\s-]+/).map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""));
      const numTokens: string[] = [];
      for (const tok of tokens) {
        const low = tok.toLowerCase();
        if (/^\d+$/.test(low) || DIGIT_WORDS[low] !== undefined || TENS_WORDS[low] !== undefined || low === "oh") {
          numTokens.push(tok);
        } else {
          break;
        }
      }
      if (numTokens.length === 0) return match;
      const digits = spokenTokensToDigits(numTokens);
      if (digits === null || digits.length === 0) return match;
      const rest = tokens.slice(numTokens.length).join(" ");
      return `${prefix.toUpperCase()}-${digits}${rest ? ` ${rest}` : ""}`;
    }
  );

  // 2. Bare spoken runs with no INV/CNT prefix, e.g. a self-correction
  //    "nahi nahi, four eight two one". Only runs that parse to exactly
  //    4 digits (an invoice ID) are rewritten.
  const numWordAlt = [...Object.keys(DIGIT_WORDS), ...Object.keys(TENS_WORDS)].join("|");
  out = out.replace(
    new RegExp(`\\b((?:${numWordAlt})(?:[\\s-]+(?:${numWordAlt})){1,})\\b`, "gi"),
    (m) => {
      const digits = spokenTokensToDigits(m.split(/[\s-]+/));
      return digits !== null && digits.length === 4 ? digits : m;
    }
  );

  return out;
}

/** Extract invoice/contract IDs from (possibly spoken-word) transcript.
 *  Self-correction rule: when more than one invoice ID is mentioned
 *  ("INV-4819 nahi nahi, 4821"), the LAST one wins. A bare 4-digit number
 *  also counts as the invoice ID when it follows a correction marker
 *  ("nahi nahi", "arre", "sorry", "matlab") or the word "invoice"/"inv"
 *  — that is how truncated speech ("verify invoice INV-48... arre 4821")
 *  still resolves. Years (19xx/20xx) never count as invoice IDs. */
function extractIds(transcript: string): { invoiceId?: string; contractId?: string } {
  const normalized = normalizeSpokenIds(transcript);

  const invoiceMatches = [...normalized.matchAll(/INV[-\s]?(\d{4})/gi)];
  const contractMatches = [...normalized.matchAll(/CNT[-\s]?(\d{3})/gi)];
  const contractId = contractMatches.length
    ? `CNT-${contractMatches[contractMatches.length - 1][1]}`
    : undefined;

  const invSpans = invoiceMatches.map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length]);
  const candidates: { index: number; value: string }[] = invoiceMatches.map((m) => ({
    index: m.index ?? 0,
    value: `INV-${m[1]}`,
  }));
  for (const m of normalized.matchAll(/\b(\d{4})\b/g)) {
    const idx = m.index ?? 0;
    if (invSpans.some(([s, e]) => idx >= s && idx < e)) continue; // digits of an INV-#### match
    if (/^(19|20)\d{2}$/.test(m[1])) continue; // a year, not an invoice ID
    const before = normalized.slice(Math.max(0, idx - 20), idx).toLowerCase();
    const afterCorrection = /(nahi nahi|nahi|arre|sorry|matlab|actually|i mean)\b/.test(before);
    const afterInvoiceWord = /(invoice|inv)[\s-]*$/.test(before);
    if (afterCorrection || afterInvoiceWord) {
      candidates.push({ index: idx, value: `INV-${m[1]}` });
    }
  }
  candidates.sort((a, b) => a.index - b.index);
  const invoiceId = candidates.length ? candidates[candidates.length - 1].value : undefined;
  return { invoiceId, contractId };
}

export async function classifyIntent(transcript: string): Promise<IntentResult> {
  const { invoiceId, contractId } = extractIds(transcript);

  let fallbackReason: string | undefined;
  const gemini = getClient();
  if (!gemini && geminiConfigured()) fallbackReason = CAP_REASON;
  if (gemini) {
    try {
      const prompt = `You are the intent classifier for Verbatim, a voice-first audit and vendor operations agent.
Classify this spoken instruction into exactly one flow: audit-check, vendor-followup, contracting, full-cycle, or unknown.
${FLOW_DESCRIPTIONS}
Instruction: "${transcript}"
Reply with JSON only: {"flow": "...", "confidence": 0.0-1.0, "reason": "one short sentence"}`;
      const raw = await generateText(gemini, CLASSIFY_MODEL, prompt, CLASSIFY_TIMEOUT_MS, "classify", CLASSIFY_CONFIG);
      const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
      if (
        !parsed ||
        !VALID_FLOWS.includes(parsed.flow) ||
        typeof parsed.confidence !== "number" ||
        !Number.isFinite(parsed.confidence)
      ) {
        throw new Error("invalid classify output");
      }
      return {
        flow: parsed.flow,
        confidence: parsed.confidence,
        reason: typeof parsed.reason === "string" ? parsed.reason : "Classified by Gemini.",
        invoiceId,
        contractId,
        engine: "gemini-text",
      };
    } catch (e) {
      fallbackReason = reasonFor(e, "classify", "rule classifier");
      console.error("[gemini] classify failed, falling back to rules:", fallbackReason);
    }
  }
  return { ...ruleClassify(transcript, invoiceId, contractId), engine: "demo-mock", fallbackReason };
}

function ruleClassify(transcript: string, invoiceId?: string, contractId?: string): IntentResult {
  // Deterministic rule-based classifier (demo engine).
  // Hinglish (roman) + Devanagari keywords sit alongside the English ones;
  // hi-IN speech recognition can return either script for the same command.
  const t = transcript.toLowerCase();
  const hasInvoiceRef = /(invoice|inv)/.test(t) || !!invoiceId;
  // Full-cycle first: an explicit "do it all" command, or a command that
  // names all three tools (audit + vendor chase + renewal) in one breath.
  const namesAllThreeTools =
    /(audit|verify|check|mismatch)/.test(t) &&
    /(chase|follow[- ]?up|vendor)/.test(t) &&
    /(renewal|renew|contract)/.test(t);
  if (
    hasInvoiceRef &&
    (/(full[- ]?cycle|full check|end[- ]?to[- ]?end|do everything|full review|complete review|poora check|pura check|sab kuch|saara kaam|ek saath)/.test(t) ||
      namesAllThreeTools)
  ) {
    return { flow: "full-cycle", invoiceId, contractId, confidence: 0.97, reason: "Keywords: full-cycle / all three tools in one command." };
  }
  if (
    /(verify|check|audit|mismatch|compare|flag|duplicate|jaanch|janch|galti|farq|rate galat|check karo|verify karo|जाँच|जांच|चेक|गलत|दोहरा)/.test(t) &&
    hasInvoiceRef
  ) {
    return { flow: "audit-check", invoiceId, contractId, confidence: 0.97, reason: "Keywords: verify/check invoice against contract." };
  }
  if (/(chase|follow[- ]?up|pending|overdue|remind|email.*vendor|vendor.*email|nudge|chase karo|follow up karo|email bhejo|yaad dila|vendor ko bolo|payment kab|मेल|भेजो|ईमेल|बकाया|भुगतान)/.test(t)) {
    return { flow: "vendor-followup", invoiceId, contractId, confidence: 0.96, reason: "Keywords: chase/follow-up on pending invoice." };
  }
  if (/(payment terms|renewal|renew|contract.*term|pull.*term|log.*renewal|terms nikalo|renewal kab|kab renew|contract ke terms|notice date|नवीनीकरण|शर्तें|शर्ते|अनुबंध)/.test(t)) {
    return { flow: "contracting", invoiceId, contractId, confidence: 0.96, reason: "Keywords: payment terms / renewal from contract." };
  }
  return { flow: "unknown", invoiceId, contractId, confidence: 0.4, reason: "No flow keywords matched." };
}

/** Draft text with Gemini when available, else return the deterministic draft. */
export async function draftWithGemini(
  kind: "finding" | "email" | "log",
  context: string,
  fallback: string
): Promise<{ text: string; engine: Engine; fallbackReason?: string }> {
  const gemini = getClient();
  if (!gemini) {
    return { text: fallback, engine: "demo-mock", fallbackReason: geminiConfigured() ? CAP_REASON : undefined };
  }
  try {
    const prompts: Record<string, string> = {
      finding: `You are Verbatim, an audit assistant. Write a concise audit finding (max 120 words) from this grounded context. State only facts present in the context, with amounts. Context:\n${context}`,
      email: `You are Verbatim, a vendor operations assistant. Draft a short, professional vendor follow-up email (max 150 words) from this grounded context. Include the invoice ID, amount, due date, and disputed amount if any. Do not invent names or figures. Context:\n${context}`,
      log: `You are Verbatim. Write a one-paragraph renewal log entry (max 80 words) from this grounded context, stating payment terms, renewal date and notice deadline. Context:\n${context}`,
    };
    const text = (await generateText(gemini, DRAFT_MODEL, prompts[kind], DRAFT_TIMEOUT_MS, "draft")).trim();
    if (!text) throw new Error("empty draft");
    return { text, engine: "gemini-text" };
  } catch (e) {
    const fallbackReason = reasonFor(e, "draft", "deterministic draft");
    console.error("[gemini] draft failed, using deterministic draft:", fallbackReason);
    return { text: fallback, engine: "demo-mock", fallbackReason };
  }
}

// --- Live probe -------------------------------------------------------------
// One 1-token call per pinned model, cached 60 s (failures too), so the header
// badge reports what answered just now instead of what is configured.

export interface ProbeResult {
  ok: boolean;
  label: string;
  checkedAt: string;
  models: { requested: string; answered?: string; answeredFrom?: "response.modelVersion" | "requested model ID"; error?: string }[];
}

const PROBE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 8_000;
let probeCache: { at: number; value: Promise<ProbeResult> } | null = null;

async function probeModel(gemini: GoogleGenAI, requested: string, config: GenerateContentConfig) {
  try {
    const res = await gemini.models.generateContent({ model: requested, contents: "ping", config: { ...config, maxOutputTokens: 1, abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS) } });
    const mv = res.modelVersion;
    return { requested, answered: mv ?? requested, answeredFrom: mv ? ("response.modelVersion" as const) : ("requested model ID" as const) };
  } catch (e) {
    const status = (e as { status?: number }).status;
    const msg = e instanceof Error ? e.message : String(e);
    return { requested, error: `${status ? `HTTP ${status}: ` : ""}${msg}`.slice(0, 500) };
  }
}

export function liveProbe(): Promise<ProbeResult> {
  if (probeCache && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache.value;
  const gemini = getClient();
  const value: Promise<ProbeResult> = !gemini
    ? Promise.resolve({ ok: false, label: labelFor("demo-mock", geminiConfigured() ? CAP_REASON : undefined), checkedAt: new Date().toISOString(), models: [] })
    : Promise.all([probeModel(gemini, CLASSIFY_MODEL, CLASSIFY_CONFIG), probeModel(gemini, DRAFT_MODEL, {})]).then((models) => {
        const ok = models.every((m) => !m.error);
        return {
          ok,
          label: ok ? `Vertex AI Gemini (${models.map((m) => m.answered).join(" + ")})` : labelFor("demo-mock", "probe failed"),
          checkedAt: new Date().toISOString(),
          models,
        };
      });
  probeCache = { at: Date.now(), value };
  return value;
}
