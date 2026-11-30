// Verbatim — noisy Hindi/Hinglish voice handling.
// classifyIntent fixtures: each asserts the flow AND the extracted
// invoice/contract IDs. End-to-end: runFlow on noisy Hinglish commands
// produces the real grounded findings (rate over-billing + duplicate
// billing) and a vendor email draft mentioning INV-4821.
// No test invents figures: every amount comes from src/data via runFlow.

import { describe, it, expect } from "vitest";
import { classifyIntent } from "../src/lib/gemini";
import { runFlow } from "../src/lib/flows";

// Force the deterministic demo engine: a GEMINI_API_KEY in the environment
// would route classifyIntent through live Gemini and make these tests
// non-deterministic. classifyIntent reads the env at call time, so
// deleting it here is enough.
delete process.env.GEMINI_API_KEY;

type Flow = "audit-check" | "vendor-followup" | "contracting" | "unknown";

const cases: Array<{
  label: string;
  transcript: string;
  flow: Flow;
  invoiceId?: string;
  contractId?: string;
}> = [
  // --- Hinglish audit-check -----------------------------------------------
  {
    label: "filler words: um / arre / toh / na",
    transcript: "um, arre, INV-4821 ka audit karo na, mismatch flag karo",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "code-mixed Hindi-English",
    transcript: "INV-4821 ka audit karo aur mismatch flag karo",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "partial / truncated transcript, corrected ID",
    transcript: "verify invoice INV-48... arre 4821",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "self-correction: last invoice ID wins",
    transcript: "INV-4819 nahi nahi, 4821 ka audit karo",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "background-noise gaps",
    transcript: "INV-4821 ka [noise] audit karo, [noise] mismatch hai",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "Devanagari-mixed command",
    transcript: "INV-4821 की जाँच करो, इसमें गलत rate hai",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "digit-word invoice ID (English)",
    transcript: "INV four eight two one ka audit karo",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "digit-word invoice ID (Hindi)",
    transcript: "INV chaar aath do ek ka audit karo, mismatch hai",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "grouped number words for the invoice ID",
    transcript: "INV forty eight twenty one check karo",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "Hinglish rate complaint: rate galat / farq",
    transcript: "arre toh, INV-4821 mein rate galat hai, farq nikalo na",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  {
    label: "Hinglish duplicate billing",
    transcript: "um, INV-4821 mein duplicate billing hai kya, check karo toh",
    flow: "audit-check",
    invoiceId: "INV-4821",
  },
  // --- Hinglish vendor follow-up ------------------------------------------
  {
    label: "Hinglish chase: vendor ko bolo / payment kab",
    transcript: "vendor ko bolo, INV-4821 ka chase karo, payment kab aayega",
    flow: "vendor-followup",
    invoiceId: "INV-4821",
  },
  {
    label: "Hinglish email follow-up: email bhejo / yaad dila",
    transcript: "INV-4821 ke liye email bhejo, vendor ko yaad dila do",
    flow: "vendor-followup",
    invoiceId: "INV-4821",
  },
  {
    label: "Hinglish follow up karo with filler",
    transcript: "arre, INV-4821 ka payment kab hoga, follow up karo na",
    flow: "vendor-followup",
    invoiceId: "INV-4821",
  },
  {
    label: "Devanagari vendor follow-up: ईमेल भेजो / बकाया",
    transcript: "INV-4821 ke liye vendor ko ईमेल भेजो, बकाया hai",
    flow: "vendor-followup",
    invoiceId: "INV-4821",
  },
  {
    label: "Hindi digit-word ID on a vendor chase",
    transcript: "INV chaar aath do ek ke liye chase karo",
    flow: "vendor-followup",
    invoiceId: "INV-4821",
  },
  // --- Hinglish contracting -------------------------------------------------
  {
    label: "Hinglish contracting: terms nikalo / renewal kab, spoken CNT ID",
    transcript: "CNT one zero four ke terms nikalo, renewal kab hai",
    flow: "contracting",
    contractId: "CNT-104",
  },
  {
    label: "Devanagari contracting: नवीनीकरण / शर्तें",
    transcript: "CNT-104 का नवीनीकरण कब है, शर्तें बताओ",
    flow: "contracting",
    contractId: "CNT-104",
  },
  {
    label: "Hinglish contracting: notice date / kab renew",
    transcript: "CNT-104 ka notice date kya hai, kab renew hoga",
    flow: "contracting",
    contractId: "CNT-104",
  },
  // --- Plain English regressions (must classify exactly as before) --------
  {
    label: "regression: plain English audit command",
    transcript: "Verify invoice INV-4821 against contract CNT-104 and flag mismatches",
    flow: "audit-check",
    invoiceId: "INV-4821",
    contractId: "CNT-104",
  },
  {
    label: "regression: plain English vendor command",
    transcript: "Chase the vendor on pending invoice INV-4821 and draft the email",
    flow: "vendor-followup",
    invoiceId: "INV-4821",
  },
  {
    label: "regression: plain English contracting command",
    transcript: "Pull the payment terms from contract CNT-104 and log the renewal date",
    flow: "contracting",
    contractId: "CNT-104",
  },
];

describe("classifyIntent — noisy Hinglish voice", () => {
  it.each(cases)("$label", async ({ transcript, flow, invoiceId, contractId }) => {
    const result = await classifyIntent(transcript);
    expect(result.flow).toBe(flow);
    expect(result.invoiceId).toBe(invoiceId);
    expect(result.contractId).toBe(contractId);
  });
});

describe("runFlow — noisy Hinglish end to end", () => {
  it("noisy Hinglish audit produces the 2 real findings (₹7,500 + ₹1,100)", async () => {
    const result = await runFlow("arre um, INV-4821 ka audit karo na, mismatch flag karo");
    expect(result.flow).toBe("audit-check");
    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((f) => f.amountInr).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
      1100, 7500,
    ]);
    const disputed = result.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0);
    expect(disputed).toBe(8600);
    expect(result.summary).toContain("1,51,998");
    expect(result.draft.body).toContain("INV-4821");
  });

  it("Hinglish vendor follow-up produces an email draft mentioning INV-4821", async () => {
    const result = await runFlow("vendor ko bolo, INV-4821 ka chase karo, email bhejo, payment kab aayega");
    expect(result.flow).toBe("vendor-followup");
    expect(result.draft.kind).toBe("email");
    expect(result.draft.body).toContain("INV-4821");
    expect(result.summary).toContain("25 days overdue");
  });
});
