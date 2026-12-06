/**
 * `suit import <path> [--as <name>] [--kind skills|commands|agents|rules]`
 * (plan Task 15): copies a directory, or a `.md` file for kinds other than
 * skills, into `library/<kind>/<name>`. It never moves or links: the
 * source is resolved to its real root, and a link inside it is copied as
 * what it points to only when that is inside the root (ruling R44,
 * `planCopy`); otherwise nothing is written. An existing name exits 1.
 *
 * The copy goes to a temp name beside the destination, then is renamed, so
 * a failed copy leaves nothing in the library.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { libraryDir } from "../../core/home.js";
import { escapePath, escapeText } from "../../core/review/plan.js";
import { checkName, type FileKind } from "../../core/manifest/types.js";
import { err, EXIT, message, out } from "./format.js";

export const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];

export function isFileKind(k: string): k is FileKind {
  return (FILE_KINDS as readonly string[]).includes(k);
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** The most entries one import copies (a backstop; ruling R44). */
export const IMPORT_ENTRY_CAP = 10_000;

interface CopyOp {
  /** Path inside the copy; "" is the root. */
  rel: string;
  from: string;
  dir: boolean;
  mode: number;
}

/** A refusal from `planCopy`; its message is already escaped. */
class PlanError extends Error {}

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
 * or a fan-out) and more than IMPORT_ENTRY_CAP entries are refused. Errors
 * name the path relative to the source, escaped.
 */
function planCopy(root: string): CopyOp[] {
  const ops: CopyOp[] = [];
  const seenDirs = new Set<string>();
  const visit = (at: string, rel: string): void => {
    if (ops.length >= IMPORT_ENTRY_CAP) throw new PlanError(`more than ${IMPORT_ENTRY_CAP} entries; import a smaller folder`);
    const shown = escapePath(rel === "" ? "." : rel);
    let real = at;
    if (fs.lstatSync(at).isSymbolicLink()) {
      try {
        real = fs.realpathSync(at);
      } catch {
        throw new PlanError(`link '${shown}' points nowhere`);
      }
      if (!within(root, real)) throw new PlanError(`link '${shown}' points outside the source; copy what it points to into the folder instead`);
    }
    const st = fs.statSync(real);
    if (st.isDirectory()) {
      if (seenDirs.has(real)) throw new PlanError(`'${shown}' reaches a directory already copied (a link loop or a second link to it)`);
      seenDirs.add(real);
      ops.push({ rel, from: real, dir: true, mode: st.mode & 0o777 });
      for (const e of fs.readdirSync(real).sort()) visit(path.join(real, e), rel === "" ? e : path.join(rel, e));
    } else if (st.isFile()) {
      ops.push({ rel, from: real, dir: false, mode: st.mode & 0o777 });
    } else {
      throw new PlanError(`'${shown}' is neither a file nor a directory`);
    }
  };
  visit(root, "");
  return ops;
}

/**
 * Carries out `ops` into `dest`. Directories stay owner-writable until every
 * file is in; the source modes are set in a second pass, deepest first.
 */
function runCopy(ops: CopyOp[], dest: string): void {
  for (const op of ops) {
    const to = path.join(dest, op.rel);
    if (op.dir) fs.mkdirSync(to, { mode: 0o700 });
    else fs.copyFileSync(op.from, to, fs.constants.COPYFILE_EXCL);
  }
  for (const op of [...ops].reverse()) fs.chmodSync(path.join(dest, op.rel), op.mode);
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

export function cmdImport(src: string, o: { as?: string; kind?: FileKind; quiet?: boolean }): number {
  const kind = o.kind ?? "skills";
  const from = path.resolve(src);
  let st: fs.Stats;
  try {
    st = fs.statSync(from);
  } catch (e) {
    err(`can't import ${escapePath(from)}: ${escapeText(message(e))}`);
    return EXIT.error;
  }

  const single = st.isFile();
  if (single && (kind === "skills" || !from.endsWith(".md"))) {
    err(kind === "skills" ? `a skill is a directory with SKILL.md; ${escapePath(from)} is a file` : `${escapePath(from)}: a single-file ${kind} entry is a .md file`);
    return EXIT.error;
  }
  if (!single && !st.isDirectory()) {
    err(`${escapePath(from)} is neither a directory nor a file`);
    return EXIT.error;
  }
  if (kind === "skills" && !fs.statSync(path.join(from, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) {
    err(`no SKILL.md in ${escapePath(from)}`);
    return EXIT.error;
  }

  const name = o.as ?? (single ? path.basename(from, ".md") : path.basename(from));
  try {
    checkName(name, `${kind} name`, "suit import");
  } catch (e) {
    err(escapeText(message(e)));
    return EXIT.error;
  }

  const kindDir = path.join(libraryDir(), kind);
  const dest = path.join(kindDir, single ? `${name}.md` : name);
  if (exists(path.join(kindDir, name)) || exists(path.join(kindDir, `${name}.md`))) {
    err(`'${kind}/${name}' is already in the library; pick another name with --as`);
    return EXIT.error;
  }

  let ops: CopyOp[];
  try {
    ops = planCopy(fs.realpathSync(from));
  } catch (e) {
    err(`can't import ${escapePath(from)}: ${e instanceof PlanError ? e.message : escapeText(message(e))}`);
    return EXIT.error;
  }

  fs.mkdirSync(kindDir, { recursive: true });
  const tmp = path.join(kindDir, `.import-${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    runCopy(ops, tmp);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try {
      removeCopy(tmp);
    } catch {
      // Reported below with the copy error; the temp name starts with a dot.
    }
    err(`can't import ${escapePath(from)}: ${escapeText(message(e))}`);
    return EXIT.error;
  }
  if (o.quiet !== true) out(`imported ${kind}/${name} into the library`);
  return EXIT.ok;
}
