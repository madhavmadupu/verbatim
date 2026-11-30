import { NextRequest, NextResponse } from "next/server";
import { runFlow, executeApproval } from "../../../lib/flows";
import { engineLabel } from "../../../lib/gemini";

export async function GET() {
  return NextResponse.json({
    product: "Verbatim — Spoken. Verified. On record.",
    engine: engineLabel(),
    liveModel: "gemini-3.8-live (adapter ready; enable with GEMINI_API_KEY + GEMINI_LIVE_ENABLED=true on Cloud Run)",
    flows: ["audit-check", "vendor-followup", "contracting", "full-cycle"],
    mode: process.env.GEMINI_API_KEY ? "gemini" : "demo",
  });
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  if (body.action === "approve") {
    const result = executeApproval(body.referenceId, body.decision, body.editedText);
    return NextResponse.json(result);
  }
  const transcript = (body.transcript ?? "").toString().trim();
  if (!transcript) {
    return NextResponse.json({ error: "transcript is required" }, { status: 400 });
  }
  const result = await runFlow(transcript);
  return NextResponse.json(result);
}
