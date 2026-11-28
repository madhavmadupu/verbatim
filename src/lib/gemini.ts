// Verbatim — Gemini adapter layer.
// Two engines, one interface:
//   * "gemini-text" — real Google Gemini API (gemini-2.5-flash) when
//     GEMINI_API_KEY is set in the environment. Used for intent
//     classification and drafting, with retrieved context injected.
//   * "demo-mock"  — deterministic on-device engine used when no key is
//     present. It performs the same tool calls (retrieval, rate
//     comparison, drafting) with transparent rules. The UI always shows
//     which engine is running; nothing is ever presented as Gemini
//     output when it is mock output.
//
// The Gemini Live API (gemini-3.8-live) adapter lives in live.ts —
// native speech-to-speech. It is wired behind GEMINI_LIVE_ENABLED and
// requires a server-side key; the demo voice path uses the browser
// Web Speech API + this text adapter.

import { GoogleGenerativeAI } from "@google/generative-ai";

export type Engine = "gemini-text" | "demo-mock";

export function activeEngine(): Engine {
  return process.env.GEMINI_API_KEY ? "gemini-text" : "demo-mock";
}

export function engineLabel(): string {
  return activeEngine() === "gemini-text"
    ? "Gemini (gemini-2.5-flash)"
    : "Demo engine — set GEMINI_API_KEY for live Gemini";
}

let client: GoogleGenerativeAI | null = null;

function getClient(): GoogleGenerativeAI | null {
  if (!process.env.GEMINI_API_KEY) return null;
  if (!client) client = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  return client;
}

export interface IntentResult {
  flow: "audit-check" | "vendor-followup" | "contracting" | "unknown";
  invoiceId?: string;
  contractId?: string;
  confidence: number;
  reason: string;
}

const FLOW_DESCRIPTIONS = `
- audit-check: verify an invoice against a contract, flag mismatches, partial audit check.
- vendor-followup: chase a vendor about a pending/overdue invoice, draft a follow-up email.
- contracting: pull payment terms / renewal date from a vendor contract and log them.
`;

/** Classify the spoken instruction into one of the three flows. */
export async function classifyIntent(transcript: string): Promise<IntentResult> {
  const invoiceMatch = transcript.match(/INV[-\s]?(\d{4})/i);
  const contractMatch = transcript.match(/CNT[-\s]?(\d{3})/i);
  const invoiceId = invoiceMatch ? `INV-${invoiceMatch[1]}` : undefined;
  const contractId = contractMatch ? `CNT-${contractMatch[1]}` : undefined;

  const gemini = getClient();
  if (gemini) {
    try {
      const model = gemini.getGenerativeModel({ model: "gemini-2.5-flash" });
      const prompt = `You are the intent classifier for Verbatim, a voice-first audit and vendor operations agent.
Classify this spoken instruction into exactly one flow: audit-check, vendor-followup, contracting, or unknown.
${FLOW_DESCRIPTIONS}
Instruction: "${transcript}"
Reply with JSON only: {"flow": "...", "confidence": 0.0-1.0, "reason": "one short sentence"}`;
      const res = await model.generateContent(prompt);
      const text = res.response.text().replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(text);
      return { ...parsed, invoiceId, contractId };
    } catch (e) {
      console.error("[gemini] classify failed, falling back to rules:", e);
    }
  }

  // Deterministic rule-based classifier (demo engine).
  const t = transcript.toLowerCase();
  if (/(verify|check|audit|mismatch|compare|flag)/.test(t) && /(invoice|inv)/.test(t)) {
    return { flow: "audit-check", invoiceId, contractId, confidence: 0.97, reason: "Keywords: verify/check invoice against contract." };
  }
  if (/(chase|follow[- ]?up|pending|overdue|remind|email.*vendor|vendor.*email|nudge)/.test(t)) {
    return { flow: "vendor-followup", invoiceId, contractId, confidence: 0.96, reason: "Keywords: chase/follow-up on pending invoice." };
  }
  if (/(payment terms|renewal|renew|contract.*term|pull.*term|log.*renewal)/.test(t)) {
    return { flow: "contracting", invoiceId, contractId, confidence: 0.96, reason: "Keywords: payment terms / renewal from contract." };
  }
  return { flow: "unknown", invoiceId, contractId, confidence: 0.4, reason: "No flow keywords matched." };
}

/** Draft text with Gemini when available, else return the deterministic draft. */
export async function draftWithGemini(
  kind: "finding" | "email" | "log",
  context: string,
  fallback: string
): Promise<{ text: string; engine: Engine }> {
  const gemini = getClient();
  if (!gemini) return { text: fallback, engine: "demo-mock" };
  try {
    const model = gemini.getGenerativeModel({ model: "gemini-2.5-flash" });
    const prompts: Record<string, string> = {
      finding: `You are Verbatim, an audit assistant. Write a concise audit finding (max 120 words) from this grounded context. State only facts present in the context, with amounts. Context:\n${context}`,
      email: `You are Verbatim, a vendor operations assistant. Draft a short, professional vendor follow-up email (max 150 words) from this grounded context. Include the invoice ID, amount, due date, and disputed amount if any. Do not invent names or figures. Context:\n${context}`,
      log: `You are Verbatim. Write a one-paragraph renewal log entry (max 80 words) from this grounded context, stating payment terms, renewal date and notice deadline. Context:\n${context}`,
    };
    const res = await model.generateContent(prompts[kind]);
    return { text: res.response.text().trim(), engine: "gemini-text" };
  } catch (e) {
    console.error("[gemini] draft failed, using deterministic draft:", e);
    return { text: fallback, engine: "demo-mock" };
  }
}
