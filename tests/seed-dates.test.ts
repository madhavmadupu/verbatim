import { describe, it, expect } from "vitest";
import { getDoc, parseInvoiceMeta } from "../src/lib/corpus";

const day = (s: string) => Date.parse(`${s.match(/\d{1,2} \w+ \d{4}/)![0]} UTC`);
const DAY = 86_400_000;

describe("P0-3 seed dates are coherent", () => {
  for (const id of ["INV-4821", "INV-4819"]) {
    it(`${id}: due date is invoice date + 30 days (Net 30)`, () => {
      const m = parseInvoiceMeta(getDoc(id).text);
      expect((day(m["Due date"]) - day(m["Invoice date"])) / DAY).toBe(30);
    });
  }

  it("INV-4821: 25 days overdue as of 28 Nov 2026 matches the 3 Nov due date", () => {
    const m = parseInvoiceMeta(getDoc("INV-4821").text);
    expect(m["Due date"]).toBe("3 November 2026 (Net 30)");
    const asOf = day(m["Days overdue"].replace(/^.*as of /, ""));
    expect((asOf - day(m["Due date"])) / DAY).toBe(parseInt(m["Days overdue"], 10));
  });

  it("INV-4821: line items bill the month before the invoice date, qty matches days in month", () => {
    const text = getDoc("INV-4821").text;
    expect(text).not.toMatch(/— November 2026/);
    expect(text).toContain("12 September 2026");
    expect(text).toMatch(/— September 2026 \| 30 days/);
  });
});
