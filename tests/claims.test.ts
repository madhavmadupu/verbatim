import fs from "fs";
import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Home from "../src/app/page";
import { runFlow, executeApproval } from "../src/lib/flows";
import { labelFor } from "../src/lib/gemini";
import { listEntries as listLedger } from "../src/lib/ledger";

describe("P0-7 honest labels and copy", () => {
  it("fallback labels use the comma form, never an em dash, one spelling each", () => {
    expect(labelFor("demo-mock", "timed out")).toBe("Demo engine, Gemini unavailable, on-device fallback");
    expect(labelFor("demo-mock")).toBe("Demo engine, configure Vertex AI for live Gemini");
  });

  it("rendered page has no em dash and the header badge follows the last result", () => {
    expect(renderToStaticMarkup(createElement(Home))).not.toContain("—");
    // Client state is not renderable in the node env; guard the wiring instead.
    expect(fs.readFileSync("src/app/page.tsx", "utf8")).toContain("result?.engineLabel ?? engine");
  });

  it("labels a silently defaulted invoice ID, and only then", async () => {
    expect((await runFlow("verify the invoice against the contract and flag mismatches")).assumedIds).toEqual(["INV-4821"]);
    expect((await runFlow("verify invoice INV-4821 against contract CNT-104")).assumedIds).toBeUndefined();
  });

  it("findings cite the section they are about (F1)", async () => {
    const r = await runFlow("verify invoice INV-4821 against contract CNT-104 and flag mismatches");
    const rate = r.findings.find((f) => f.title.startsWith("Rate mismatch"))!;
    const dup = r.findings.find((f) => f.title.startsWith("Duplicate billing"))!;
    expect([rate.citation.docId, rate.citation.section]).toEqual(["CNT-104", "1. Services and rate card"]);
    expect([dup.citation.docId, dup.citation.section]).toEqual(["CNT-104", "2. Payment terms"]);
    expect(dup.citation.excerpt).toContain("Duplicate billing");

    const c = await runFlow("pull the payment terms from contract CNT-104 and log the renewal date");
    expect(c.findings.map((f) => f.citation.section)).toEqual(["2. Payment terms", "4. Renewal"]);
    expect(c.findings.map((f) => f.title).join(" ")).not.toMatch(/extracted/i);
    expect(c.plan.map((p) => p.label).join(" ")).not.toMatch(/extract/i);
  });

  it("vendor follow-up on a paid invoice needs no approval and posts nothing (F-10)", async () => {
    const r = await runFlow("chase the vendor on invoice INV-4819 and draft the email");
    expect(r.flow).toBe("vendor-followup");
    expect(r.requiresApproval).toBe(false);
    expect(r.summary).not.toContain("follow-up rule applies");
    expect(executeApproval(r.referenceId, "approved").ok).toBe(false);
    expect(listLedger().filter((e) => e.referenceId === r.referenceId)).toEqual([]);
  });

  it("vendor follow-up on the overdue invoice says drafts, not sends", async () => {
    const r = await runFlow("chase the vendor on pending invoice INV-4821 and draft the email");
    expect(r.requiresApproval).toBe(true);
    expect(r.summary).toContain("follow-up rule applies");
    expect(`${r.summary} ${r.approvalNote} ${r.voiceConfirmation}`).not.toMatch(/marked sent|to send/);
    expect(executeApproval(r.referenceId, "approved").confirmation).not.toMatch(/marked sent/);
  });

  it("full-cycle on a not-overdue invoice logs no vendor follow-up (F-10)", async () => {
    const r = await runFlow("do the full check on invoice INV-4819: audit it, chase the vendor and check the contract renewal");
    expect(r.flow).toBe("full-cycle");
    expect(r.summary).not.toMatch(/so a vendor follow-up email is drafted/);
    executeApproval(r.referenceId, "approved");
    const types = listLedger().filter((e) => e.referenceId === r.referenceId).map((e) => e.type);
    expect(types).not.toContain("vendor_email_sent");
  });
});
