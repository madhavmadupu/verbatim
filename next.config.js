/** @type {import('next').NextConfig} */
const nextConfig = {
  // Demo data lives in src/data; API routes read it from disk.
  // No client-side secrets: the Gemini key (if set) stays server-side.
  // Ledger/audit consolidation: /api/ledger and /api/audit are rewrites
  // into /api/agent, not separate routes. On Vercel serverless each route
  // is its own function with its own in-memory state, so a separate
  // /api/ledger function could never see entries approved in /api/agent
  // (undo always answered "No ledger entry found"). All ledger and audit
  // state lives in the agent function; these rewrites keep the old URLs
  // working for the UI and any direct callers.
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/api/ledger", destination: "/api/agent?view=ledger" },
        { source: "/api/audit", destination: "/api/agent?view=audit" },
      ],
    };
  },
};
module.exports = nextConfig;
