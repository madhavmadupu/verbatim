// Vitest setup: redirect the writable audit trail + ledger to a fresh
// temp dir per test-file worker, so tests never touch the tracked
// src/data/audit-trail.json or the real ledger file.
// Corpus docs (src/data/*.md) are still read from the real project dir.
import fs from "fs";
import os from "os";
import path from "path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verbatim-test-"));
process.env.VERBATIM_DATA_DIR = dir;
import { clearVertexEnv } from "./vertex-env";
clearVertexEnv(); // a real Vertex config in the shell must never make tests go live
