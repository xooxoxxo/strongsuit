/**
 * `suit library remove <kind:name> [--json]`: deletes an item from the library.
 *
 * Refuses while a suit names the item, and lists those suits; refuses when any
 * suit fails to load, since it could be one of them. A linked item loses only
 * the link. The item's note stays, so adding it back finds it.
 */

import fs from "node:fs";
import path from "node:path";
import { lstatOrNull } from "../../fsutil.js";
import { libraryDir, suitsDir } from "../../core/home.js";
import { mcpLibraryDir } from "../../core/mcp-library.js";
import { checkName } from "../../core/manifest/types.js";
import { escapeText } from "../../core/review/plan.js";
import { loadSuitDoc } from "../../core/suits.js";
import { EditError, parseRef, type Ref } from "./edit.js";
import { err, EXIT, message, out } from "./format.js";

/**
 * The suits whose own lists name the item (ignoring case, as macOS does for the
 * file). Unlike `listSuitNames`, a linked suit whose target is gone counts.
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
    if (!entry.isSymbolicLink() && (!entry.isDirectory() || lstatOrNull(path.join(suitsDir(), entry.name, "suit.yaml")) === null)) continue;
    let names: string[];
    try {
      const m = loadSuitDoc(entry.name).manifest;
      names = kind === "mcp" ? Object.keys(m.mcp) : m[kind];
    } catch (e) {
      throw new EditError(`suit '${entry.name}' can't be loaded, so it may use ${kind}:${name}; fix it first (${message(e)})`);
    }
    if (names.some((n) => n.toLowerCase() === name.toLowerCase())) naming.push(entry.name);
  }
  return naming;
}

/** The item's path in the library: a dir or link, or a `.md` / `.yaml` file. */
function itemPath({ kind, name }: Ref): string {
  const ref = `${kind}:${name}`;
  const dir = kind === "mcp" ? mcpLibraryDir() : path.join(libraryDir(), kind);
  const candidates = kind === "mcp" ? [`${name}.yaml`] : kind === "skills" ? [name] : [name, `${name}.md`];
  const found = candidates.map((c) => path.join(dir, c)).filter((p) => lstatOrNull(p) !== null);
  if (found.length === 0) throw new EditError(`${ref} is not in the library`);
  if (found.length > 1) throw new EditError(`${ref} exists as both '${name}' and '${name}.md'; remove one yourself`);
  return found[0];
}

export async function cmdLibraryRemove(refArg: string, o: { json?: boolean }): Promise<number> {
  try {
    const ref = parseRef(refArg, "suit library remove");
    const target = itemPath(ref);
    const suits = suitsNaming(ref);
    if (suits.length > 0) {
      throw new EditError(`${ref.kind}:${ref.name} is in these suits: ${suits.join(", ")}; remove it from them first`);
    }
    // A link is unlinked, never followed.
    if (lstatOrNull(target)?.isSymbolicLink() === true) fs.unlinkSync(target);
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
