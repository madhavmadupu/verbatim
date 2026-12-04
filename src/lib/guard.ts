// Verbatim: request guards for the API routes (demo passphrase, per-IP rate limit, token compare).
import { createHash, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";

export const KEY_HEADER = "x-verbatim-key";

/** Constant-time string compare (both sides hashed, so length does not leak). */
export function safeEqual(a: string, b: string): boolean {
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

/** Null when allowed. With VERBATIM_DEMO_KEY unset nothing is required, so judges are never locked out. */
export function demoKeyDenied(req: Request): NextResponse | null {
  const key = process.env.VERBATIM_DEMO_KEY;
  if (!key || safeEqual(req.headers.get(KEY_HEADER) ?? "", key)) return null;
  return NextResponse.json({ error: "Demo passphrase required.", passphraseRequired: true }, { status: 401 });
}

const LIMIT = 30; // requests per IP per window; the judge flow uses well under 10 a minute
const WINDOW_MS = 60_000;
// shortcut: counters are per serverless instance (same as the Gemini cap); upgrade to a shared store for a hard global limit.
const hits = new Map<string, { n: number; reset: number }>();

/** Null when allowed; a 429 once an IP exceeds LIMIT requests in WINDOW_MS. */
export function rateLimited(req: Request, now = Date.now()): NextResponse | null {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || req.headers.get("x-real-ip") || "unknown";
  if (hits.size > 1000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  let h = hits.get(ip);
  if (!h || h.reset <= now) hits.set(ip, (h = { n: 0, reset: now + WINDOW_MS }));
  if (++h.n <= LIMIT) return null;
  const retry = Math.ceil((h.reset - now) / 1000);
  return NextResponse.json(
    { error: `Rate limit exceeded: more than ${LIMIT} requests a minute from your address. Try again in ${retry} s.` },
    { status: 429, headers: { "Retry-After": String(retry) } }
  );
}
