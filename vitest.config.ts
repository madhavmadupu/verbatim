import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" }, // tests render page.tsx (tsconfig keeps jsx: preserve for Next)
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    // Corpus docs are read from process.cwd()/src/data (real seed data);
    // only the writable audit trail + ledger are redirected to a temp dir
    // by tests/setup.ts, so the tracked audit-trail.json is never touched.
  },
});
