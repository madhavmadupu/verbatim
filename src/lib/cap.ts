// Verbatim: per-instance daily cap on Gemini-backed steps (classify, draft, tool loop).
// shortcut: the counter lives in memory, so each serverless instance has its own
// budget and a cold start resets it; upgrade to a shared store if a hard global cap is needed.

const DEFAULT_CAP = 300;

export const CAP_REASON = "daily Gemini cap reached";

/** GEMINI_DAILY_CAP: a whole number of steps per UTC day; 0 turns Gemini off. Unset or invalid uses the default. */
export function dailyCap(): number {
  const raw = process.env.GEMINI_DAILY_CAP?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_CAP;
}

let day = "";
let used = 0;

function roll(now: Date) {
  const today = now.toISOString().slice(0, 10);
  if (today !== day) {
    day = today;
    used = 0;
  }
}

export function capReached(now = new Date()): boolean {
  roll(now);
  return used >= dailyCap();
}

/** Count one Gemini-backed step; false means the cap is reached and the caller must use the demo engine. */
export function takeGeminiStep(now = new Date()): boolean {
  if (capReached(now)) return false;
  used++;
  return true;
}
