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

/** A published copy could not be put in place (see `publishDir`). */
export class PublishError extends Error {
  constructor(
    public dest: string,
    message: string,
  ) {
    super(`${dest}: ${message}`);
    this.name = "PublishError";
  }
}

/**
 * Sets snapshot modes below and on `dir`: files `0444`, or `0555` when any
 * exec bit is set; directories `0555`. Children first, so the walk can still
 * read each directory. Links are left alone, never followed.
 */
export function setReadOnlyModes(dir: string): void {
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(dir)) setReadOnlyModes(path.join(dir, name));
    fs.chmodSync(dir, 0o555);
  } else {
    fs.chmodSync(dir, st.mode & 0o111 ? 0o555 : 0o444);
  }
}

function removeTree(dir: string): void {
  makeWritableRecursive(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Publishes the finished tree `tmp` at `dest`, read-only, with one rename.
 *
 * - `dest` free: `tmp` is renamed into it → `"published"`.
 * - `dest` already there (another writer, or the same content published
 *   before): `verify(dest)` decides. True → `tmp` is removed and the existing
 *   copy reused → `"reused"`. False → `PublishError`; the existing copy is left
 *   as it is, for the caller to report.
 * - Any failure removes `tmp` (made writable first) and rethrows.
 *
 * The root of `tmp` stays writable until after the rename: some systems
 * need write permission on a directory to move it to another parent.
 */
export function publishDir(tmp: string, dest: string, verify: (dest: string) => boolean): "published" | "reused" {
  try {
    setReadOnlyModes(tmp);
    fs.chmodSync(tmp, 0o755);
    const reuse = (): "reused" => {
      if (!verify(dest)) throw new PublishError(dest, "a different copy is already there");
      removeTree(tmp);
      return "reused";
    };
    if (fs.existsSync(dest)) return reuse();
    try {
      fs.renameSync(tmp, dest);
    } catch (err) {
      // Another writer got there between the check and the rename. A read-only
      // existing directory gives EACCES (macOS) instead of ENOTEMPTY.
      const code = (err as NodeJS.ErrnoException).code;
      if (!["EEXIST", "ENOTEMPTY", "EACCES", "EPERM"].includes(code ?? "") || !fs.existsSync(dest)) throw err;
      return reuse();
    }
    fs.chmodSync(dest, 0o555);
    return "published";
  } catch (err) {
    removeTree(tmp);
    throw err;
  }
}
