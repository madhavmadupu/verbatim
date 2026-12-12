// P0-4: per-approval tokens, optional demo passphrase, per-IP rate limit. Real flows, route handlers called directly.
import { describe, it, expect, afterEach } from "vitest";
import type { NextRequest } from "next/server";
import { POST as agentPost, GET as agentGet } from "../src/app/api/agent/route";

let n = 0;
const req = (body?: unknown, headers: Record<string, string> = {}, method = "POST") =>
  new Request("http://localhost/api/x", {
    method,
    headers: { "x-forwarded-for": `10.0.0.${++n}`, ...headers }, // fresh IP per request unless a test pins one
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as NextRequest;
// Ledger/audit reads are served by the agent function (?view=...); the
// /api/ledger and /api/audit URLs are rewrites to it (next.config.js).
const viewReq = (view: string, headers: Record<string, string> = {}) =>
  new Request(`http://localhost/api/agent?view=${view}`, {
    method: "GET",
    headers: { "x-forwarded-for": `10.0.0.${++n}`, ...headers },
  }) as unknown as NextRequest;
const run = async () =>
  (await (await agentPost(req({ transcript: "Verify invoice INV-4821 against contract CNT-104 and flag mismatches" }))).json());
const approve = (referenceId: string, approvalToken?: string) =>
  agentPost(req({ action: "approve", referenceId, approvalToken, decision: "approved" }));

afterEach(() => { delete process.env.VERBATIM_DEMO_KEY; });

describe("per-approval tokens", () => {
  it("issues a token with each pending result", async () => {
    expect((await run()).approvalToken).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("approve with a guessed reference ID and no token fails, and leaves it pending", async () => {
    const r = await run();
    const res = await approve(r.referenceId);
    expect(res.status).toBe(403);
    expect((await approve(r.referenceId, "not-the-token")).status).toBe(403);
    expect((await (await approve(r.referenceId, r.approvalToken)).json()).ok).toBe(true);
  });

  it("approve with the right token succeeds", async () => {
    const r = await run();
    const res = await approve(r.referenceId, r.approvalToken);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });
});

describe("demo passphrase (VERBATIM_DEMO_KEY)", () => {
  it("is off by default: no header needed on any route", async () => {
    expect((await agentGet(viewReq("audit"))).status).toBe(200);
    expect((await agentGet(viewReq("ledger"))).status).toBe(200);
    expect((await agentPost(req({ transcript: "" }))).status).toBe(400); // reaches validation, not 401
  });

  it("when set, rejects a missing or wrong header and accepts the right one on every route", async () => {
    process.env.VERBATIM_DEMO_KEY = "open-sesame";
    for (const h of [{}, { "x-verbatim-key": "wrong" }]) {
      expect((await agentGet(viewReq("audit", h))).status).toBe(401);
      expect((await agentGet(viewReq("ledger", h))).status).toBe(401);
      expect((await agentPost(req({ transcript: "x" }, h))).status).toBe(401);
    }
    const ok = { "x-verbatim-key": "open-sesame" };
    expect((await agentGet(viewReq("audit", ok))).status).toBe(200);
    expect((await agentGet(viewReq("ledger", ok))).status).toBe(200);
    expect((await agentPost(req({ transcript: "" }, ok))).status).toBe(400);
  });
});

describe("per-IP rate limit on /api/agent", () => {
  it("returns an honest 429 with Retry-After once an IP exceeds the limit, without affecting other IPs", async () => {
    const ip = { "x-forwarded-for": "203.0.113.9" };
    for (let i = 0; i < 30; i++) expect((await agentPost(req({ transcript: "" }, ip))).status).toBe(400);
    const res = await agentPost(req({ transcript: "" }, ip));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect((await res.json()).error).toMatch(/Rate limit exceeded/);
    expect((await agentPost(req({ transcript: "" }))).status).toBe(400);
  });
});
