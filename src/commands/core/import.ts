/**
 * `suit import <path> [--as <name>] [--kind skills|commands|agents|rules]`
 * (plan Task 15): copies a directory, or a `.md` file for kinds other than
 * skills, into `library/<kind>/<name>`. It never moves or links: a source
 * that is a link is copied from its target, and links inside it are copied
 * as the files they point to. An existing name exits 1.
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
    fs.cpSync(fs.realpathSync(from), tmp, { recursive: true, dereference: true, errorOnExist: true, force: false });
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    err(`can't import ${escapeText(from)}: ${escapeText(message(e))}`);
    return EXIT.error;
  }
  if (o.quiet !== true) out(`imported ${kind}/${name} into the library`);
  return EXIT.ok;
}
