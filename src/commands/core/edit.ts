/**
 * `suit edit <suit> --add <kind:name> --remove <kind:name> [--from <suit>] [--json]`:
 * add or remove items of a v2 suit, through the core (`loadSuitDoc` /
 * `saveSuitV2`), one load and one save.
 *
 * A ref is `skills:x`, `commands:x`, `agents:x`, `rules:x` or `mcp:x`.
 * `--from <suit>` names the suit an `mcp:` add copies its server entry from.
 * An add of an item the suit already names, or gets through `extends`, is a
 * no-op with a note. A remove of an item only a parent gives is an error naming
 * the parent. Everything is checked before a skill is imported from
 * `~/.claude/skills`; the import is a copy and stays if the save then fails.
 * The save compares the file hash read at the start, so a concurrent edit is
 * refused with "changed". Rewriting goes through `serializeManifestV2`: key
 * order is normalized and YAML comments are not kept.
 */

import fs from "node:fs";
import path from "node:path";
import { libraryDir, userHome } from "../../core/home.js";
import { resolveLayers } from "../../core/layers.js";
import { checkName, type FileKind, type ManifestV2 } from "../../core/manifest/types.js";
import { escapeText } from "../../core/review/plan.js";
import { loadSuitDoc, saveSuitV2, type SuitDoc } from "../../core/suits.js";
import { err, EXIT, message, out } from "./format.js";
import { cmdImport, FILE_KINDS, isFileKind } from "./import.js";

export type RefKind = FileKind | "mcp";
export interface Ref {
  kind: RefKind;
  name: string;
}

export interface EditJson {
  state: "ok";
  suit: string;
  added: string[];
  removed: string[];
  notes: string[];
}

/** A refused edit (bad ref, inherited item, missing donor): message only, no stack. */
export class EditError extends Error {}

const refText = (r: Ref): string => `${r.kind}:${r.name}`;

/** Splits on the first `:`. Throws `EditError` on an unknown kind or a name `checkName` refuses. */
export function parseRef(s: string): Ref {
  const i = s.indexOf(":");
  if (i < 0) throw new EditError(`'${s}' is not <kind>:<name> (kinds: ${[...FILE_KINDS, "mcp"].join(", ")})`);
  const kind = s.slice(0, i);
  const name = s.slice(i + 1);
  if (kind !== "mcp" && !isFileKind(kind)) {
    throw new EditError(`unknown kind '${kind}' in '${s}' (kinds: ${[...FILE_KINDS, "mcp"].join(", ")})`);
  }
  try {
    checkName(name, "name", "suit edit");
  } catch (e) {
    throw new EditError(`'${s}': ${message(e)}`);
  }
  return { kind: kind as RefKind, name };
}

function ownNames(m: ManifestV2, kind: RefKind): string[] {
  return kind === "mcp" ? Object.keys(m.mcp) : m[kind];
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Pure: applies the changes to a copy of `doc.manifest`. `inherited` maps
 * `kind:name` to the parent suit that gives it. `changes.from` is the donor
 * manifest for `mcp:` adds. Removes run before adds.
 */
export function applyEdit(
  doc: SuitDoc,
  changes: { add: Ref[]; remove: Ref[]; from?: ManifestV2 },
  inherited: Map<string, string>,
): { manifest: ManifestV2; added: string[]; removed: string[]; notes: string[] } {
  if (doc.readOnly) throw new EditError(`suit '${doc.name}' is read-only (a link or a v1 manifest); edit its target`);
  const m = doc.manifest;
  const manifest: ManifestV2 = {
    ...m,
    skills: [...m.skills],
    commands: [...m.commands],
    agents: [...m.agents],
    rules: [...m.rules],
    mcp: Object.assign(Object.create(null) as ManifestV2["mcp"], m.mcp),
  };
  const added: string[] = [];
  const removed: string[] = [];
  const notes: string[] = [];
  const parentOf = (r: Ref): string | undefined => {
    for (const [k, v] of inherited) if (same(k, refText(r))) return v;
    return undefined;
  };
  const find = (r: Ref): string | undefined => ownNames(manifest, r.kind).find((n) => same(n, r.name));

  for (const a of changes.add) {
    if (changes.remove.some((r) => r.kind === a.kind && same(r.name, a.name))) {
      throw new EditError(`${refText(a)} is both added and removed`);
    }
  }
  for (const r of changes.remove) {
    const own = find(r);
    if (own === undefined) {
      const parent = parentOf(r);
      if (parent !== undefined) throw new EditError(`${refText(r)} comes from ${parent}; edit ${parent}`);
      notes.push(`${refText(r)} not in ${doc.name}`);
      continue;
    }
    if (r.kind === "mcp") delete manifest.mcp[own];
    else manifest[r.kind] = manifest[r.kind].filter((n) => n !== own);
    removed.push(`${r.kind}:${own}`);
  }
  for (const a of changes.add) {
    if (find(a) !== undefined) {
      notes.push(`${refText(a)} already in ${doc.name}`);
      continue;
    }
    const parent = parentOf(a);
    if (parent !== undefined) {
      notes.push(`${refText(a)} already in ${parent}`);
      continue;
    }
    if (a.kind === "mcp") {
      const entry = changes.from?.mcp[a.name];
      if (entry === undefined) throw new EditError(`${refText(a)}: --from <suit> must name a suit that defines mcp server '${a.name}'`);
      manifest.mcp[a.name] = entry;
    } else {
      manifest[a.kind].push(a.name);
    }
    added.push(refText(a));
  }
  return { manifest, added, removed, notes };
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function inLibrary(kind: FileKind, name: string): boolean {
  const dir = path.join(libraryDir(), kind);
  return isDir(path.join(dir, name)) || (kind !== "skills" && fs.existsSync(path.join(dir, `${name}.md`)));
}

/** `kind:name` → the suit that gives it, across the suit's `extends` parents. */
function inheritedItems(m: ManifestV2): Map<string, string> {
  const map = new Map<string, string>();
  if (m.extends.length === 0) return map;
  const parents = resolveLayers(m.extends, (name) => ({ manifest: loadSuitDoc(name).manifest }));
  for (const [key, layer] of Object.entries(parents.origins)) map.set(key, layer);
  return map;
}

/** Test seam: runs after the imports and before the save. */
export interface EditHooks {
  afterImport?: () => void;
}

export async function cmdEdit(
  suit: string,
  o: { add: string[]; remove: string[]; from?: string; json?: boolean },
  hooks: EditHooks = {},
): Promise<number> {
  const fail = (text: string): number => {
    if (o.json === true) out(JSON.stringify({ state: "error", message: text }));
    else err(escapeText(text));
    return EXIT.error;
  };
  let result: EditJson;
  try {
    if (o.add.length === 0 && o.remove.length === 0) throw new EditError("nothing to do: give --add <kind:name> and/or --remove <kind:name>");
    const add = o.add.map(parseRef);
    const remove = o.remove.map(parseRef);
    const doc = loadSuitDoc(suit);
    let from: ManifestV2 | undefined;
    if (add.some((r) => r.kind === "mcp")) {
      if (o.from === undefined) throw new EditError("--add mcp:<name> needs --from <suit> that defines the server");
      from = loadSuitDoc(o.from).manifest;
    }
    const applied = applyEdit(doc, { add, remove, ...(from === undefined ? {} : { from }) }, inheritedItems(doc.manifest));

    // Everything is valid. Find what only ~/.claude/skills has; anything else missing is an error.
    const toImport: string[] = [];
    for (const ref of applied.added) {
      const r = parseRef(ref);
      if (r.kind === "mcp" || inLibrary(r.kind, r.name)) continue;
      if (r.kind === "skills" && isDir(path.join(userHome(), ".claude", "skills", r.name))) toImport.push(r.name);
      else throw new EditError(`${ref} is not in the library${r.kind === "skills" ? " or ~/.claude/skills" : ""}`);
    }
    if (applied.added.length === 0 && applied.removed.length === 0) {
      result = { state: "ok", suit, added: [], removed: [], notes: applied.notes };
    } else {
      for (const name of toImport) {
        const code = cmdImport(path.join(userHome(), ".claude", "skills", name), { as: name, kind: "skills", quiet: true });
        if (code !== EXIT.ok) throw new EditError(`can't import skills:${name} from ~/.claude/skills`);
      }
      hooks.afterImport?.();
      saveSuitV2(applied.manifest, doc.rawHash);
      result = { state: "ok", suit, added: applied.added, removed: applied.removed, notes: applied.notes };
    }
  } catch (e) {
    return fail(message(e));
  }
  if (o.json === true) {
    out(JSON.stringify(result));
    return EXIT.ok;
  }
  for (const a of result.added) out(`added ${escapeText(a)}`);
  for (const r of result.removed) out(`removed ${escapeText(r)}`);
  for (const n of result.notes) out(escapeText(n));
  return EXIT.ok;
}
