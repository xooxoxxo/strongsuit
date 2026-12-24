/**
 * `suit library remove <kind:name> [--json]`: deletes an item from the library.
 *
 * Refuses while a suit names the item, and lists those suits; refuses when any
 * suit fails to load, since it could be one of them. A linked item loses only
 * the link. A linked library or kind folder is refused: what is inside belongs
 * to its target. The item's note stays, so adding it back finds it.
 */

import fs from "node:fs";
import path from "node:path";
import { libraryDir, suitsDir } from "../../core/home.js";
import { mcpLibraryDir } from "../../core/mcp-library.js";
import { checkName } from "../../core/manifest/types.js";
import { escapeText } from "../../core/review/plan.js";
import { loadSuitDoc } from "../../core/suits.js";
import { EditError, parseRef, type Ref } from "./edit.js";
import { err, EXIT, message, out } from "./format.js";

/** `lstat` or `stat`; undefined only when there is nothing there. Any other error is thrown. */
function statOf(p: string, stat: (p: string) => fs.Stats = fs.lstatSync): fs.Stats | undefined {
  try {
    return stat(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // ELOOP: a link that leads nowhere, like a dangling one.
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return undefined;
    throw e;
  }
}

/**
 * The suits whose own lists name the item (ignoring case, as macOS does for the
 * file). Unlike `listSuitNames`, a linked suit whose target is gone counts, and
 * a suit that can't be looked at stops the removal.
 */
function suitsNaming({ kind, name }: Ref): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(suitsDir(), { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const naming: string[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    try {
      checkName(entry.name, "suit name", "suit library remove");
    } catch {
      continue; // not a suit
    }
    let names: string[];
    try {
      if (!entry.isSymbolicLink() && statOf(path.join(suitsDir(), entry.name, "suit.yaml")) === undefined) continue;
      const m = loadSuitDoc(entry.name).manifest;
      names = kind === "mcp" ? Object.keys(m.mcp) : m[kind];
    } catch (e) {
      throw new EditError(`suit '${entry.name}' can't be loaded, so it may use ${kind}:${name}; fix it first (${message(e)})`);
    }
    if (names.some((n) => n.toLowerCase() === name.toLowerCase())) naming.push(entry.name);
  }
  return naming;
}

/**
 * The item's entries in the library, matching what `suit library` calls an item:
 * `<name>` is a folder, or a link to one or to nothing; `<name>.md` (not for
 * skills) is a file or a link that doesn't lead to a folder. A file or a link
 * ending in `.md` is never `<name>.md`'s own item, and a plain file is never
 * `<name>`. An mcp server is `<name>.yaml`.
 */
export function libraryEntries({ kind, name }: Ref): string[] {
  const dir = kind === "mcp" ? mcpLibraryDir() : path.join(libraryDir(), kind);
  const followed = (p: string): fs.Stats | undefined => statOf(p, fs.statSync);
  const found: string[] = [];
  const own = path.join(dir, kind === "mcp" ? `${name}.yaml` : name);
  const st = statOf(own);
  if (st !== undefined) {
    let isItem: boolean;
    if (kind === "mcp") isItem = !st.isDirectory();
    else if (st.isSymbolicLink()) {
      const target = followed(own);
      isItem = target === undefined ? kind === "skills" || !name.endsWith(".md") : target.isDirectory();
    } else isItem = st.isDirectory();
    if (isItem) found.push(own);
  }
  if (kind !== "skills" && kind !== "mcp") {
    const file = path.join(dir, `${name}.md`);
    const fileSt = statOf(file);
    if (fileSt !== undefined && !fileSt.isDirectory() && followed(file)?.isDirectory() !== true) found.push(file);
  }
  return found;
}

/** The one entry to delete. A linked library or kind folder is refused. */
function itemPath(item: Ref): string {
  const { kind, name } = item;
  const ref = `${kind}:${name}`;
  const dir = kind === "mcp" ? mcpLibraryDir() : path.join(libraryDir(), kind);
  for (const d of [libraryDir(), dir]) {
    if (statOf(d)?.isSymbolicLink() === true) throw new EditError(`${d} is a link; delete ${ref} in its target yourself`);
  }
  const found = libraryEntries(item);
  if (found.length === 0) throw new EditError(`${ref} is not in the library`);
  if (found.length > 1) throw new EditError(`${ref} exists as both '${name}' and '${name}.md'; remove one yourself`);
  return found[0];
}

export async function cmdLibraryRemove(refArg: string, o: { json?: boolean; extra?: string[] }): Promise<number> {
  try {
    if (o.extra !== undefined && o.extra.length > 0) {
      throw new EditError(`remove one item at a time (extra: ${o.extra.join(" ")})`);
    }
    const ref = parseRef(refArg, "suit library remove");
    const target = itemPath(ref);
    const suits = suitsNaming(ref);
    if (suits.length > 0) {
      throw new EditError(`${ref.kind}:${ref.name} is in these suits: ${suits.join(", ")}; remove it from them first`);
    }
    // A link is unlinked, never followed.
    if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target);
    else fs.rmSync(target, { recursive: true });
    if (o.json === true) out(JSON.stringify({ state: "ok", kind: ref.kind, name: ref.name }));
    else out(`removed ${escapeText(`${ref.kind}:${ref.name}`)} from the library`);
    return EXIT.ok;
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    else err(escapeText(message(e)));
    return EXIT.error;
  }
}
