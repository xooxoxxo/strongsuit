/**
 * `suit import <path> [--as <name>] [--kind skills|commands|agents|rules]`
 * (plan Task 15): copies a directory, or a `.md` file for kinds other than
 * skills, into `library/<kind>/<name>`. It never moves or links: the
 * source is resolved to its real root, and a link inside it is copied as
 * what it points to only when that is inside the root (ruling R44,
 * `copyTree` in `src/core/copy.ts`); otherwise nothing is written. An
 * existing name exits 1. A failed copy leaves nothing in the library.
 */

import fs from "node:fs";
import path from "node:path";
import { copyTree, CopyRefusedError } from "../../core/copy.js";
import { libraryDir } from "../../core/home.js";
import { escapePath, escapeText } from "../../core/review/plan.js";
import { checkName, type FileKind } from "../../core/manifest/types.js";
import { err, EXIT, message, out } from "./format.js";

export { within } from "../../core/copy.js";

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

  try {
    copyTree(from, dest);
  } catch (e) {
    err(`can't import ${escapePath(from)}: ${e instanceof CopyRefusedError ? e.message : escapeText(message(e))}`);
    return EXIT.error;
  }
  if (o.quiet !== true) out(`imported ${kind}/${name} into the library`);
  return EXIT.ok;
}
