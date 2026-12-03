import fs from "node:fs";
import path from "node:path";

/**
 * Adds owner write (and, for directories, owner read/search) permission to
 * `dir` and everything below it, so a read-only published tree can be removed.
 * Walks with lstat and never follows symlinks. A missing `dir` is a no-op.
 */
export function makeWritableRecursive(dir: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    fs.chmodSync(dir, (st.mode & 0o7777) | 0o700);
    for (const name of fs.readdirSync(dir)) makeWritableRecursive(path.join(dir, name));
  } else {
    fs.chmodSync(dir, (st.mode & 0o7777) | 0o200);
  }
}
