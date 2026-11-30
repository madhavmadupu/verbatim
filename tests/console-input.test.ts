import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Home from "../src/app/page";
import { runFlow } from "../src/lib/flows";

describe("P0-2 text input for the voice console", () => {
  const html = renderToStaticMarkup(createElement(Home));

  it("renders a textarea for typed commands that mentions Hinglish", () => {
    expect(html).toMatch(/<textarea[^>]*class="transcript"/);
    expect(html).toContain("Hinglish");
  });

  it("every 'type' hint points at something that exists", () => {
    expect(html).toContain("type your command below");
    expect(html).not.toContain("Live transcript appears here");
  });

  it("a typed Hinglish command goes through the same agent path as the mic", async () => {
    const r = await runFlow("arre INV-4821 ka audit karo na, mismatch batao");
    expect(r.flow).toBe("audit-check");
    expect(r.findings.reduce((s, f) => s + (f.amountInr ?? 0), 0)).toBe(8600);
  });
});
