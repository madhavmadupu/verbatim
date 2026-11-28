// Verbatim — Gemini Live API adapter (native speech-to-speech).
//
// Model pinned to gemini-3.8-live per the hackathon research (older Live
// models were retired 17 Nov 2026). Server-to-server auth only.
//
// STATUS: implemented as a typed adapter with the same tool declarations
// the text engine uses (lookup_invoice, lookup_contract, flag_discrepancy,
// draft_vendor_email, log_audit_finding, search_policy_docs). It is NOT
// wired into the demo voice path yet — the demo uses the browser
// Web Speech API for mic input + the text Gemini adapter, because Live
// needs a server-side key and a persistent WebSocket session that the
// current demo host (Vercel serverless) cannot hold open.
//
// To enable: set GEMINI_API_KEY and GEMINI_LIVE_ENABLED=true, deploy the
// backend on Cloud Run (long-lived WebSocket), and point the voice
// console at /api/live. The function declarations below are the contract
// the Live session uses — the same tools the demo engine already calls.

export const LIVE_MODEL = "gemini-3.8-live";

export const LIVE_FUNCTION_DECLARATIONS = [
  {
    name: "lookup_invoice",
    description: "Retrieve an invoice by ID, including line items, totals, due date and status.",
    parameters: {
      type: "OBJECT",
      properties: { invoiceId: { type: "STRING", description: "e.g. INV-4821" } },
      required: ["invoiceId"],
    },
  },
  {
    name: "lookup_contract",
    description: "Retrieve a vendor contract by ID, including the rate card, payment terms and renewal date.",
    parameters: {
      type: "OBJECT",
      properties: { contractId: { type: "STRING", description: "e.g. CNT-104" } },
      required: ["contractId"],
    },
  },
  {
    name: "flag_discrepancy",
    description: "Record an audit finding (rate mismatch or duplicate billing) against an invoice.",
    parameters: {
      type: "OBJECT",
      properties: {
        invoiceId: { type: "STRING" },
        title: { type: "STRING" },
        detail: { type: "STRING" },
        amountInr: { type: "NUMBER" },
      },
      required: ["invoiceId", "title", "detail"],
    },
  },
  {
    name: "draft_vendor_email",
    description: "Draft a vendor follow-up email for a pending or overdue invoice. Draft only — sending needs human approval.",
    parameters: {
      type: "OBJECT",
      properties: {
        invoiceId: { type: "STRING" },
        vendorName: { type: "STRING" },
      },
      required: ["invoiceId"],
    },
  },
  {
    name: "search_policy_docs",
    description: "Search policy documents (payment policy, audit procedure) for the rule that applies.",
    parameters: {
      type: "OBJECT",
      properties: { query: { type: "STRING" } },
      required: ["query"],
    },
  },
  {
    name: "log_audit_finding",
    description: "Write an approved finding, email or renewal entry to the audit trail with a reference ID.",
    parameters: {
      type: "OBJECT",
      properties: {
        referenceId: { type: "STRING" },
        action: { type: "STRING" },
      },
      required: ["referenceId", "action"],
    },
  },
];

/** Live session config — passed to the Gemini Live API on session start. */
export function liveSessionConfig() {
  return {
    model: LIVE_MODEL,
    config: {
      responseModalities: ["AUDIO"],
      // English (India) + Hindi; the native-audio model switches
      // languages naturally, including Hinglish code-switching.
      speechConfig: { languageCode: "en-IN" },
      systemInstruction: {
        parts: [
          {
            text: "You are Verbatim, a voice-first audit and vendor operations agent. You understand English, Hindi and Hinglish. You never change money or vendor status without human approval. Every answer cites its source document. You confirm completed work by voice with a reference ID.",
          },
        ],
      },
      tools: [{ functionDeclarations: LIVE_FUNCTION_DECLARATIONS }],
      // Barge-in: generation is cancelled on interruption and pending
      // function calls are discarded (toolCallCancellation).
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}
