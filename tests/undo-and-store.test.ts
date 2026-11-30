// P0-5 (F-4, F-5): undo guard on reversal entries, atomic writes, and
// corrupt-file handling. Each test gets its own temp VERBATIM_DATA_DIR and a
// fresh module graph, because the data dir and in-memory state are read at import.
import fs from "fs";
import os from "os";
import path from "path";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";

let dir: string;

async function fresh() {
  vi.resetModules();
  return {
    ledger: await import("../src/lib/ledger"),
    audit: await import("../src/lib/audit"),
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "verbatim-p05-"));
  process.env.VERBATIM_DATA_DIR = dir;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const hold = { referenceId: "VRB-AUD-2026-1", type: "payment_hold" as const, amountInr: 8600, invoiceId: "INV-4821" };

describe("undo guard (F-4)", () => {
  it("refuses to undo a reversal entry via undoAll and undoEntry, and posts nothing new", async () => {
    const { ledger } = await fresh();
    ledger.postEntry("k1", hold);
    const first = ledger.undoAll("VRB-AUD-2026-1");
    expect(first.ok).toBe(true);
    const revRef = (first as { reversals: { referenceId: string }[] }).reversals[0].referenceId;
    expect(revRef).toMatch(/^VRB-REV-/);
    const before = ledger.listEntries().length;

    for (const result of [ledger.undoAll(revRef), ledger.undoEntry(revRef)]) {
      expect(result.ok).toBe(false);
      expect((result as { reason: string }).reason).toMatch(/is a reversal and cannot be undone/);
    }
    expect(ledger.listEntries()).toHaveLength(before);
    expect(ledger.listEntries().find((e) => e.referenceId === revRef)?.status).toBe("posted");
  });

  it("refuses a second undo of the same entry and posts no second reversal", async () => {
    const { ledger } = await fresh();
    ledger.postEntry("k2", hold);
    expect(ledger.undoAll("VRB-AUD-2026-1").ok).toBe(true);
    const again = ledger.undoAll("VRB-AUD-2026-1");
    expect(again.ok).toBe(false);
    expect(ledger.undoEntry("VRB-AUD-2026-1").ok).toBe(false);
    expect(ledger.listEntries().filter((e) => e.type === "reversal")).toHaveLength(1);
  });
});

describe("atomic writes and corrupt files (F-5)", () => {
  it("writes via temp file and rename, leaving no .tmp file and a .bak of the previous good state", async () => {
    const { ledger } = await fresh();
    ledger.postEntry("a1", hold);
    ledger.postEntry("a2", { ...hold, referenceId: "VRB-AUD-2026-2" });
    const files = fs.readdirSync(dir);
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(files).toContain("ledger.json.bak");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "ledger.json"), "utf8")).entries).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "ledger.json.bak"), "utf8")).entries).toHaveLength(1);
  });

  it("restores the audit trail from backup on a corrupt file: keeps entries, never reuses a reference ID", async () => {
    const { audit } = await fresh();
    const ids = [audit.nextRef("AUD"), audit.nextRef("AUD"), audit.nextRef("AUD")];
    for (const id of ids) audit.logEntry({ referenceId: id, sessionId: "s", actor: "agent", action: "x", flow: "f", detail: "d" });
    const file = path.join(dir, "audit-trail.json");
    const goodEntries = audit.listEntries().length;
    fs.writeFileSync(file, '{"entries": [ {"referenceId": "trunc'); // torn write

    const { audit: after } = await fresh();
    expect(after.listEntries().length).toBeGreaterThanOrEqual(goodEntries - 1);
    const next = after.nextRef("AUD");
    expect(ids).not.toContain(next);
    expect(fs.existsSync(`${file}.corrupt`)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).entries.length).toBeGreaterThan(0); // main file repaired
    expect(console.error).toHaveBeenCalled();
  });

  it("with a corrupt ledger and no backup, never overwrites the file with an empty one", async () => {
    await fresh();
    const file = path.join(dir, "ledger.json");
    const corrupt = '{"entries": [{"idempotencyKey": "k", "referenceId": "VRB-AUD-2026-9"';
    fs.writeFileSync(file, corrupt);

    const { ledger: after } = await fresh();
    after.postEntry("new", { ...hold, referenceId: "VRB-AUD-2026-10" }); // would persist if not frozen
    expect(fs.readFileSync(file, "utf8")).toBe(corrupt);
    expect(fs.readFileSync(`${file}.corrupt`, "utf8")).toBe(corrupt);
  });

  it("restores a corrupt ledger from backup", async () => {
    const { ledger } = await fresh();
    ledger.postEntry("r1", hold);
    ledger.postEntry("r2", { ...hold, referenceId: "VRB-AUD-2026-2" });
    fs.writeFileSync(path.join(dir, "ledger.json"), "not json");

    const { ledger: after } = await fresh();
    expect(after.listEntries().map((e) => e.idempotencyKey)).toEqual(["r1"]);
  });
});
