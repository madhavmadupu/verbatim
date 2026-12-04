import { NextRequest, NextResponse } from "next/server";
import { demoKeyDenied } from "../../../lib/guard";
import { listEntries, undoAll } from "../../../lib/ledger";

export async function GET(req: NextRequest) {
  const denied = demoKeyDenied(req);
  if (denied) return denied;
  return NextResponse.json({ entries: listEntries() });
}

export async function POST(req: NextRequest) {
  const denied = demoKeyDenied(req);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  if (body.action !== "undo" || typeof body.referenceId !== "string" || !body.referenceId) {
    return NextResponse.json(
      { ok: false, reason: "Only { action: \"undo\", referenceId } is supported." },
      { status: 400 }
    );
  }
  // undoAll reverses every still-posted entry sharing the referenceId:
  // one entry for a single-flow approval, three for a full-cycle chain.
  try {
    return NextResponse.json(undoAll(body.referenceId));
  } catch (e) {
    console.error("[api/ledger] unexpected failure:", e);
    return NextResponse.json(
      { ok: false, error: `Ledger request failed: ${e instanceof Error ? e.message : "unexpected error"}` },
      { status: 500 }
    );
  }
}
