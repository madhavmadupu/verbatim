import { NextRequest, NextResponse } from "next/server";
import { runFlow, executeApproval, approvalTokenOk, undoLedgerReference } from "../../../lib/flows";
import { liveProbe } from "../../../lib/gemini";
import { demoKeyDenied, rateLimited } from "../../../lib/guard";
import { listEntries as listLedgerEntries } from "../../../lib/ledger";
import { listEntries as listAuditEntries, toCsv as auditToCsv } from "../../../lib/audit";

// Worst case is about 55 s (full-cycle: classify + tool loop + drafts, each with its own timeout), so
// a slow Gemini call ends in a labelled demo fallback before the platform kills the function.
// 60 s is the Vercel Hobby ceiling.
export const maxDuration = 60;

// All ledger and audit state lives in THIS function (see below): approve
// posts entries here, undo reverses them here, and the ledger/audit reads
// are served here. /api/ledger and /api/audit are rewrites to this route
// (next.config.js), not separate functions: on Vercel serverless each
// route is its own function with its own in-memory state, so serving undo
// from /api/ledger meant it always read an empty ledger ("No ledger entry
// found for referenceId ...") after an approval posted in /api/agent.
export async function GET(req: NextRequest) {
  const denied = demoKeyDenied(req) ?? rateLimited(req);
  if (denied) return denied;
  const url = new URL(req.url);
  // After a rewrite req.url may be the original URL (/api/ledger, no
  // query) or the rewritten one (/api/agent?view=ledger): accept both.
  const view =
    url.searchParams.get("view") ??
    (url.pathname === "/api/ledger" ? "ledger" : url.pathname === "/api/audit" ? "audit" : null);
  if (view === "ledger") return NextResponse.json({ entries: listLedgerEntries() });
  if (view === "audit") {
    if (url.searchParams.get("format") === "csv") {
      return new NextResponse(auditToCsv(), {
        headers: { "Content-Type": "text/csv", "Content-Disposition": "attachment; filename=verbatim-audit-trail.csv" },
      });
    }
    return NextResponse.json({ entries: listAuditEntries() });
  }
  if (view) return NextResponse.json({ error: `Unknown view: ${view}` }, { status: 400 });
  const probe = await liveProbe();
  return NextResponse.json({
    product: "Verbatim: Spoken. Verified. On record.",
    engine: probe.label,
    probe,
    liveModel: "gemini-3.8-live (typed adapter only, not wired in: no WebSocket, no /api/live route)",
    flows: ["audit-check", "vendor-followup", "contracting", "full-cycle"],
    mode: probe.ok ? "gemini" : "demo",
  });
}

const DECISIONS = ["approved", "edited", "rejected"];

function fail(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

export async function POST(req: NextRequest) {
  const denied = demoKeyDenied(req) ?? rateLimited(req);
  if (denied) return denied;
  const raw = await req.json().catch(() => null);
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  try {
    if (body.action === "approve") {
      if (typeof body.decision !== "string" || !DECISIONS.includes(body.decision)) {
        return fail("decision must be one of: approved, edited, rejected", 400);
      }
      if (typeof body.referenceId !== "string" || !body.referenceId.trim()) {
        return fail("referenceId must be a non-empty string", 400);
      }
      // Same answer for a wrong token and an unknown reference, so IDs cannot be probed.
      if (!approvalTokenOk(body.referenceId, body.approvalToken)) {
        return fail("Missing or invalid approval token for that reference ID.", 403);
      }
      const editedText = typeof body.editedText === "string" ? body.editedText : undefined;
      return NextResponse.json(
        executeApproval(body.referenceId, body.decision as "approved" | "edited" | "rejected", editedText)
      );
    }
    if (body.action === "undo") {
      // Same function that posted the entries (see GET above): undoLedgerReference
      // reverses every still-posted entry sharing the referenceId, one
      // entry for a single-flow approval, three for a full-cycle chain.
      // Reversal semantics unchanged: the original is marked reversed and
      // a NEW reversal entry is posted, never deleted. If the approval was
      // recorded on another serverless instance, the entries are rebuilt
      // from the invoice and contract on file first (see flows.ts).
      if (typeof body.referenceId !== "string" || !body.referenceId.trim()) {
        return fail("referenceId must be a non-empty string", 400);
      }
      const hint = {
        invoiceId: typeof body.invoiceId === "string" ? body.invoiceId : undefined,
        contractId: typeof body.contractId === "string" ? body.contractId : undefined,
        followupTriggered: typeof body.followupTriggered === "boolean" ? body.followupTriggered : undefined,
      };
      try {
        return NextResponse.json(undoLedgerReference(body.referenceId, hint));
      } catch (e) {
        console.error("[api/agent] undo failed:", e);
        return fail(`Undo failed: ${e instanceof Error ? e.message : "unexpected error"}`, 500);
      }
    }
    if (typeof body.transcript !== "string" || !body.transcript.trim() || body.transcript.trim().length > 2000) {
      return fail("transcript must be a string of 1 to 2000 characters", 400);
    }
    return NextResponse.json(await runFlow(body.transcript.trim()));
  } catch (e) {
    console.error("[api/agent] unexpected failure:", e);
    return fail(`Agent request failed: ${e instanceof Error ? e.message : "unexpected error"}`, 500);
  }
}
