// Verbatim — crash-safe JSON persistence shared by audit.ts and ledger.ts.
// Writes go to a temp file and are renamed into place, with the previous good
// file kept as <file>.bak. A file that fails to parse is never treated as
// empty: it is preserved as <file>.corrupt, the state is restored from the
// backup if possible, and otherwise the caller must stay in memory only
// (frozen) so the corrupt file is never overwritten.

import fs from "fs";

export type LoadResult<T> =
  | { data: T | undefined; frozen: false; restored: boolean } // data undefined = no file yet
  | { data: undefined; frozen: true; restored: false };

export function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw err;
  }
}

export function loadJson<T>(file: string): LoadResult<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { data: undefined, frozen: false, restored: false };
    console.error(`[verbatim] cannot read ${file}; staying in memory only, file untouched:`, err);
    return { data: undefined, frozen: true, restored: false };
  }
  try {
    return { data: JSON.parse(raw) as T, frozen: false, restored: false };
  } catch (err) {
    console.error(`[verbatim] ${file} is corrupt (${(err as Error).message}); preserving it as .corrupt and trying the backup.`);
  }
  try { fs.writeFileSync(`${file}.corrupt`, raw, "utf8"); } catch { /* read-only FS */ }
  try {
    const bakRaw = fs.readFileSync(`${file}.bak`, "utf8");
    const data = JSON.parse(bakRaw) as T;
    try { writeAtomic(file, bakRaw); } catch { /* read-only FS */ }
    console.error(`[verbatim] restored ${file} from backup.`);
    return { data, frozen: false, restored: true };
  } catch {
    console.error(`[verbatim] no usable backup for ${file}; staying in memory only, file untouched.`);
    return { data: undefined, frozen: true, restored: false };
  }
}

export function saveJson(file: string, value: unknown) {
  // Keep the last good file as .bak, but never overwrite it with a bad one.
  try { JSON.parse(fs.readFileSync(file, "utf8")); fs.copyFileSync(file, `${file}.bak`); } catch { /* no good file to back up */ }
  writeAtomic(file, JSON.stringify(value, null, 2));
}
