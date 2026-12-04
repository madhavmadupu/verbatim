import { NextRequest, NextResponse } from "next/server";
import { runFlow, executeApproval, approvalTokenOk } from "../../../lib/flows";
import { liveProbe } from "../../../lib/gemini";
import { demoKeyDenied, rateLimited } from "../../../lib/guard";

// Worst case is about 55 s (full-cycle: classify + tool loop + drafts, each with its own timeout), so
// a slow Gemini call ends in a labelled demo fallback before the platform kills the function.
// 60 s is the Vercel Hobby ceiling.
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const denied = demoKeyDenied(req) ?? rateLimited(req);
  if (denied) return denied;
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
    if (typeof body.transcript !== "string" || !body.transcript.trim() || body.transcript.trim().length > 2000) {
      return fail("transcript must be a string of 1 to 2000 characters", 400);
    }
    return NextResponse.json(await runFlow(body.transcript.trim()));
  } catch (e) {
    console.error("[api/agent] unexpected failure:", e);
    return fail(`Agent request failed: ${e instanceof Error ? e.message : "unexpected error"}`, 500);
  }
}
