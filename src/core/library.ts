/**
 * Library lookup. Every kind lives at `<root>/<kind>/<name>`: a directory,
 * or (for kinds other than skills) a single file `<name>.md`. The core does
 * not use the legacy layout where skills sit flat under `library/<skill>`.
 */

import fs from "node:fs";
import path from "node:path";
import { libraryDir } from "./home.js";
import { checkName, type FileKind } from "./manifest/types.js";
import { TreeError, treeHash, walkTree, type TreeEntry } from "./tree.js";

export interface LibraryComponent {
  kind: FileKind;
  name: string;
  /** The real path that was walked. */
  root: string;
  /** True for the single-file form `<name>.md`. */
  single: boolean;
  entries: TreeEntry[];
  hash: string;
}

export interface ReadComponentOptions {
  /**
   * Follow a component root (or kind directory) that is a symlink. Default
   * true for the user's own library; false for a staging quarantine copy.
   */
  allowAdoptedRoot?: boolean;
  /** The directory holding `<kind>/<name>`; default `libraryDir()`. */
  root?: string;
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Finds `<kind>/<name>` (directory form) or `<kind>/<name>.md` and walks its complete tree. */
export function readComponent(kind: FileKind, name: string, opts: ReadComponentOptions = {}): LibraryComponent {
  if (!FILE_KINDS.includes(kind)) throw new TreeError(String(kind), "is not a file component kind");
  checkName(name, `${kind} name`, "library");
  const label = `${kind}/${name}`;
  const allowAdopted = opts.allowAdoptedRoot ?? true;
  const kindDir = path.join(opts.root ?? libraryDir(), kind);

  if (!allowAdopted && lstatOrNull(kindDir)?.isSymbolicLink()) {
    throw new TreeError(kind, "kind directory is a link, which isn't allowed here");
  }

  const dirPath = path.join(kindDir, name);
  const filePath = path.join(kindDir, `${name}.md`);
  const dirSt = lstatOrNull(dirPath);
  const fileSt = kind === "skills" ? null : lstatOrNull(filePath);
  if (dirSt && fileSt) throw new TreeError(label, `exists as both '${name}' and '${name}.md'`);
  const single = fileSt !== null;
  const at = single ? filePath : dirPath;
  const st = single ? fileSt : dirSt;
  if (!st) {
    const hint = kind === "skills" ? "" : ` or '${name}.md'`;
    throw new TreeError(label, `not found (looked for '${name}'${hint} in ${kindDir})`);
  }
  if (st.isSymbolicLink() && !allowAdopted) {
    throw new TreeError(label, "component root is a link, which isn't allowed here");
  }

  let real: string;
  try {
    real = fs.realpathSync(at);
  } catch (err) {
    throw new TreeError(label, `can't be resolved (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  const realSt = fs.statSync(real);
  if (single ? !realSt.isFile() : !realSt.isDirectory()) {
    throw new TreeError(label, single ? `'${name}.md' is not a file` : `'${name}' is not a directory`);
  }

  const entries = walkTree(real, single ? { logicalName: `${name}.md` } : {});
  if (kind === "skills" && !entries.some((e) => e.path === "SKILL.md" && e.type !== "dir")) {
    throw new TreeError(label, "a skill needs SKILL.md");
  }
  return { kind, name, root: real, single, entries, hash: treeHash(entries) };
}
