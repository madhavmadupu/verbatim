// Route-handler validation: call POST directly with Request objects, no server.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const flows = vi.hoisted(() => ({ runFlow: vi.fn(), executeApproval: vi.fn(), approvalTokenOk: vi.fn(() => true) }));
vi.mock("../src/lib/flows", () => flows);

import { POST as agentPost } from "../src/app/api/agent/route";
import nextConfig from "../next.config.js";

const post = (body: unknown) =>
  new Request("http://localhost/api/x", { method: "POST", body: JSON.stringify(body) }) as unknown as NextRequest;

beforeEach(() => {
  flows.runFlow.mockReset();
  flows.executeApproval.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

async function expectJson(res: Response, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toContain("application/json");
  return res.json();
}

describe("POST /api/agent validation", () => {
  it("rejects a bad decision with 400", async () => {
    const j = await expectJson(await agentPost(post({ action: "approve", referenceId: "R1", decision: "maybe" })), 400);
    expect(j.error).toContain("decision");
    expect(flows.executeApproval).not.toHaveBeenCalled();
  });

  it("rejects a missing referenceId with 400", async () => {
    const j = await expectJson(await agentPost(post({ action: "approve", decision: "approved" })), 400);
    expect(j.error).toContain("referenceId");
  });

  it("rejects an empty transcript with 400", async () => {
    await expectJson(await agentPost(post({ transcript: "   " })), 400);
    expect(flows.runFlow).not.toHaveBeenCalled();
  });

  it("rejects a 2500-char transcript with 400", async () => {
    await expectJson(await agentPost(post({ transcript: "a".repeat(2500) })), 400);
    expect(flows.runFlow).not.toHaveBeenCalled();
  });

  it("rejects a non-string transcript with 400", async () => {
    await expectJson(await agentPost(post({ transcript: 4821 })), 400);
  });

  it("passes valid input through", async () => {
    flows.runFlow.mockResolvedValue({ ok: true });
    flows.executeApproval.mockReturnValue({ ok: true });
    await expectJson(await agentPost(post({ transcript: "verify INV-4821" })), 200);
    expect(flows.runFlow).toHaveBeenCalledWith("verify INV-4821");
    await expectJson(await agentPost(post({ action: "approve", referenceId: "R1", decision: "rejected" })), 200);
    expect(flows.executeApproval).toHaveBeenCalledWith("R1", "rejected", undefined);
  });

  it("returns JSON 500 when runFlow throws", async () => {
    flows.runFlow.mockRejectedValueOnce(new Error("kaboom"));
    const j = await expectJson(await agentPost(post({ transcript: "verify INV-4821" })), 500);
    expect(j.error).toContain("kaboom");
  });

  it("returns JSON 500 when executeApproval throws", async () => {
    flows.executeApproval.mockImplementationOnce(() => {
      throw new Error("ledger down");
    });
    const j = await expectJson(await agentPost(post({ action: "approve", referenceId: "R1", decision: "approved" })), 500);
    expect(j.error).toContain("ledger down");
  });
});

describe("POST /api/agent undo validation (ledger consolidated into /api/agent)", () => {
  it("keeps 400 on bad input, and rewrites /api/ledger and /api/audit to the agent function", async () => {
    await expectJson(await agentPost(post({ action: "undo" })), 400);
    await expectJson(await agentPost(post({ action: "nope", referenceId: "R1" })), 400);
    // The rewrite is what makes undo read the same memory approve wrote:
    // without it /api/ledger is a separate serverless function with an empty ledger.
    const rules = (await nextConfig.rewrites()).beforeFiles;
    expect(rules).toContainEqual({ source: "/api/ledger", destination: "/api/agent?view=ledger" });
    expect(rules).toContainEqual({ source: "/api/audit", destination: "/api/agent?view=audit" });
  });
});
