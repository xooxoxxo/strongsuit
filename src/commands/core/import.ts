/**
 * `suit import <path> [--as <name>] [--kind skills|commands|agents|rules]`
 * (plan Task 15): copies a directory, or a `.md` file for kinds other than
 * skills, into `library/<kind>/<name>`. It never moves or links: a source
 * that is a link, and every link inside it, is copied as what it points to
 * (`copyFollowingLinks`). An existing name exits 1.
 *
 * The copy goes to a temp name beside the destination, then is renamed, so
 * a failed copy leaves nothing in the library.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { libraryDir } from "../../core/home.js";
import { escapeText } from "../../core/review/plan.js";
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

/**
 * Copies `src` to `dest`, following every link (`fs.cpSync`'s `dereference`
 * only follows the top-level source). A link back to a directory being
 * copied is refused, not followed forever. File modes are kept.
 */
function copyFollowingLinks(src: string, dest: string, ancestors: string[]): void {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    const real = fs.realpathSync(src);
    if (ancestors.includes(real)) throw new Error(`${src} links back to a directory being copied`);
    fs.mkdirSync(dest, { mode: 0o700 });
    for (const e of fs.readdirSync(src)) copyFollowingLinks(path.join(src, e), path.join(dest, e), [...ancestors, real]);
    fs.chmodSync(dest, st.mode & 0o777);
  } else if (st.isFile()) {
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest, st.mode & 0o777);
  } else {
    throw new Error(`${src} is neither a file nor a directory`);
  }
}

export function cmdImport(src: string, o: { as?: string; kind?: FileKind; quiet?: boolean }): number {
  const kind = o.kind ?? "skills";
  const from = path.resolve(src);
  let st: fs.Stats;
  try {
    st = fs.statSync(from);
  } catch (e) {
    err(`can't import ${escapeText(from)}: ${escapeText(message(e))}`);
    return EXIT.error;
  }

  const single = st.isFile();
  if (single && (kind === "skills" || !from.endsWith(".md"))) {
    err(kind === "skills" ? `a skill is a directory with SKILL.md; ${escapeText(from)} is a file` : `${escapeText(from)}: a single-file ${kind} entry is a .md file`);
    return EXIT.error;
  }
  if (!single && !st.isDirectory()) {
    err(`${escapeText(from)} is neither a directory nor a file`);
    return EXIT.error;
  }
  if (kind === "skills" && !fs.statSync(path.join(from, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) {
    err(`no SKILL.md in ${escapeText(from)}`);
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

  fs.mkdirSync(kindDir, { recursive: true });
  const tmp = path.join(kindDir, `.import-${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    copyFollowingLinks(fs.realpathSync(from), tmp, []);
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    err(`can't import ${escapeText(from)}: ${escapeText(message(e))}`);
    return EXIT.error;
  }
  if (o.quiet !== true) out(`imported ${kind}/${name} into the library`);
  return EXIT.ok;
}
