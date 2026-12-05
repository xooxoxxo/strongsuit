/**
 * Safe copying into the library, shared by `suit import` (plan Task 15) and
 * `suit migrate` (Task 16). It never moves or links: the source is resolved
 * to its real root, and a link inside it is copied as what it points to only
 * when that is inside the root (ruling R44, `planCopy`); otherwise nothing is
 * written. The copy goes to a temp name beside the destination, then is
 * renamed, so a failed copy leaves nothing behind.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { escapePath } from "./review/plan.js";

/** The most entries one copy holds (a backstop; ruling R44). */
export const COPY_ENTRY_CAP = 10_000;

interface CopyOp {
  /** Path inside the copy; "" is the root. */
  rel: string;
  from: string;
  dir: boolean;
  mode: number;
}

/** A refusal from `planCopy`; its message is already escaped. */
export class CopyRefusedError extends Error {}

/**
 * Whether `p` is `root` or inside it. `path.relative` compares as the
 * platform does (case-insensitively on Windows); a path on another drive
 * comes back absolute.
 */
export function within(root: string, p: string, paths: typeof path = path): boolean {
  const r = paths.relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(`..${paths.sep}`) && !paths.isAbsolute(r));
}

/**
 * Plans the copy of `root` (a real path) before anything is written (ruling
 * R44). Links are followed only when their real path is inside `root`; a
 * link pointing outside, a dangling link, a directory reached twice (a loop
 * or a fan-out) and more than COPY_ENTRY_CAP entries are refused. Errors
 * name the path relative to the source, escaped.
 */
function planCopy(root: string): CopyOp[] {
  const ops: CopyOp[] = [];
  const seenDirs = new Set<string>();
  const visit = (at: string, rel: string): void => {
    if (ops.length >= COPY_ENTRY_CAP) throw new CopyRefusedError(`more than ${COPY_ENTRY_CAP} entries; copy a smaller folder`);
    const shown = escapePath(rel === "" ? "." : rel);
    let real = at;
    if (fs.lstatSync(at).isSymbolicLink()) {
      try {
        real = fs.realpathSync(at);
      } catch {
        throw new CopyRefusedError(`link '${shown}' points nowhere`);
      }
      if (!within(root, real)) throw new CopyRefusedError(`link '${shown}' points outside the source; copy what it points to into the folder instead`);
    }
    const st = fs.statSync(real);
    if (st.isDirectory()) {
      if (seenDirs.has(real)) throw new CopyRefusedError(`'${shown}' reaches a directory already copied (a link loop or a second link to it)`);
      seenDirs.add(real);
      ops.push({ rel, from: real, dir: true, mode: st.mode & 0o777 });
      for (const e of fs.readdirSync(real).sort()) visit(path.join(real, e), rel === "" ? e : path.join(rel, e));
    } else if (st.isFile()) {
      ops.push({ rel, from: real, dir: false, mode: st.mode & 0o777 });
    } else {
      throw new CopyRefusedError(`'${shown}' is neither a file nor a directory`);
    }
  };
  visit(root, "");
  return ops;
}

/**
 * Carries out `ops` into `dest`. Directories stay owner-writable until every
 * file is in; the source modes are set in a second pass, deepest first. The
 * root's own mode is left to the caller: macOS won't rename a directory that
 * isn't writable, so it is set after the rename.
 */
function runCopy(ops: CopyOp[], dest: string): void {
  for (const op of ops) {
    const to = path.join(dest, op.rel);
    if (op.dir) fs.mkdirSync(to, { mode: 0o700 });
    else fs.copyFileSync(op.from, to, fs.constants.COPYFILE_EXCL);
  }
  for (const op of [...ops].reverse()) if (op.rel !== "") fs.chmodSync(path.join(dest, op.rel), op.mode);
}

/** Removes a partial copy, making its directories writable first. */
function removeCopy(p: string): void {
  const open = (d: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(d);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;
    fs.chmodSync(d, 0o700);
    for (const e of fs.readdirSync(d)) open(path.join(d, e));
  };
  try {
    open(p);
  } finally {
    fs.rmSync(p, { recursive: true, force: true });
  }
}

/** Runs `copyTree`'s checks on `from` without copying; throws as `copyTree` would before writing. */
export function checkCopy(from: string): void {
  planCopy(fs.realpathSync(from));
}

/**
 * Copies the file or directory `from` (followed to its real path) to `dest`,
 * which must not exist (checked first; the rename doesn't recheck); `dest`'s
 * parent is created. Throws
 * `CopyRefusedError` when the plan refuses, before anything is written;
 * any other failure removes the partial copy and rethrows.
 */
export function copyTree(from: string, dest: string): void {
  if (fs.lstatSync(dest, { throwIfNoEntry: false }) !== undefined) throw new Error(`${escapePath(dest)} already exists`);
  const ops = planCopy(fs.realpathSync(from));
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.copy-${path.basename(dest)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    runCopy(ops, tmp);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try {
      removeCopy(tmp);
    } catch {
      // The copy error is the one that matters; the temp name starts with a dot.
    }
    throw e;
  }
  // The root's mode, now that it is in place (see runCopy).
  fs.chmodSync(dest, ops[0].mode);
}
