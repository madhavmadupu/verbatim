import { NextResponse } from "next/server";
import { demoKeyDenied } from "../../../lib/guard";
import { listEntries, toCsv } from "../../../lib/audit";

export async function GET(req: Request) {
  const denied = demoKeyDenied(req);
  if (denied) return denied;
  const url = new URL(req.url);
  if (url.searchParams.get("format") === "csv") {
    return new NextResponse(toCsv(), {
      headers: { "Content-Type": "text/csv", "Content-Disposition": "attachment; filename=verbatim-audit-trail.csv" },
    });
  }
  return NextResponse.json({ entries: listEntries() });
}
