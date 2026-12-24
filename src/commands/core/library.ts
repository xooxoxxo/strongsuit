/**
 * `suit library [--json]`: every library item (all kinds), every skill in
 * `~/.claude/skills` that is not in the library yet (`available`), and every
 * MCP server in the library or defined by a suit, with the suits naming each.
 * A former copy (`<server>-from-<suit>`) no suit uses under that name is listed
 * with its server, not as a row of its own.
 *
 * `suits` lists the suits that name an item themselves, not through
 * `extends`. MCP entries carry names only, never a server's settings.
 * With `--json`, stdout holds one `LibraryJson` document (or
 * `{ state: "error", message }` with exit 1) and nothing else.
 */

import fs from "node:fs";
import path from "node:path";
import { readFrontmatter } from "../../frontmatter.js";
import { libraryDir, userHome } from "../../core/home.js";
import { checkName, type FileKind } from "../../core/manifest/types.js";
import { formerCopies, listLibraryMcp } from "../../core/mcp-library.js";
import { escapeText } from "../../core/review/plan.js";
import { listSuitNames, loadSuitDoc } from "../../core/suits.js";
import { err, EXIT, message, out } from "./format.js";
import { FILE_KINDS } from "./import.js";

export interface LibraryItem {
  kind: FileKind;
  name: string;
  description?: string;
  state: "library" | "available";
  suits: string[];
}

export interface LibraryMcp {
  name: string;
  suits: string[];
  inLibrary: boolean;
  /** Former copies of this server kept in the library. */
  copies: { name: string; suit: string }[];
  /** Why the library's file can't be read. */
  error?: string;
}

export interface LibraryJson {
  items: LibraryItem[];
  mcp: LibraryMcp[];
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function readDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw e;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function validName(name: string): boolean {
  try {
    checkName(name, "name", "suit library");
    return true;
  } catch {
    return false;
  }
}

function descriptionOf(file: string): string | undefined {
  try {
    const d = readFrontmatter(file).description;
    return typeof d === "string" && d !== "" ? d : undefined;
  } catch {
    return undefined;
  }
}

/** Library names of one kind: a directory `<name>` or, for non-skills, a `<name>.md` file. */
function libraryNames(kind: FileKind): Map<string, string | undefined> {
  const names = new Map<string, string | undefined>();
  for (const e of readDir(path.join(libraryDir(), kind))) {
    const full = path.join(libraryDir(), kind, e.name);
    if (isDir(full)) {
      if (validName(e.name)) names.set(e.name, descriptionOf(path.join(full, "SKILL.md")));
    } else if (kind !== "skills" && e.name.endsWith(".md")) {
      const name = e.name.slice(0, -3);
      if (validName(name)) names.set(name, descriptionOf(full));
    }
  }
  return names;
}

export function buildLibrary(): LibraryJson {
  // Suits that name each item / server themselves. An unloadable suit is skipped.
  const named = new Map<string, string[]>();
  const mcpSuits = new Map<string, string[]>();
  for (const suit of listSuitNames()) {
    let doc;
    try {
      doc = loadSuitDoc(suit);
    } catch {
      continue;
    }
    for (const kind of FILE_KINDS) for (const n of doc.manifest[kind]) push(named, `${kind}:${n}`, suit);
    for (const n of Object.keys(doc.manifest.mcp)) push(mcpSuits, n, suit);
  }

  const items: LibraryItem[] = [];
  for (const kind of FILE_KINDS) {
    const inLib = libraryNames(kind);
    for (const name of [...inLib.keys()].sort(byName)) {
      const description = inLib.get(name);
      items.push({
        kind,
        name,
        ...(description === undefined ? {} : { description }),
        state: "library",
        suits: named.get(`${kind}:${name}`) ?? [],
      });
    }
    if (kind !== "skills") continue;
    const claudeSkills = path.join(userHome(), ".claude", "skills");
    for (const e of readDir(claudeSkills)) {
      const full = path.join(claudeSkills, e.name);
      if (!isDir(full) || !validName(e.name) || inLib.has(e.name)) continue;
      const description = descriptionOf(path.join(full, "SKILL.md"));
      items.push({
        kind,
        name: e.name,
        ...(description === undefined ? {} : { description }),
        state: "available",
        suits: named.get(`skills:${e.name}`) ?? [],
      });
    }
  }
  items.sort((a, b) => FILE_KINDS.indexOf(a.kind) - FILE_KINDS.indexOf(b.kind) || byName(a.name, b.name));

  return { items, mcp: mcpRows(mcpSuits) };
}

/** One row per server in the library or in a suit; unused former copies go under their server. */
function mcpRows(mcpSuits: Map<string, string[]>): LibraryMcp[] {
  const held = new Map(listLibraryMcp().map((e) => [e.name, e.error]));
  const names = [...new Set([...held.keys(), ...mcpSuits.keys()])].sort(byName);
  const copies = new Map(
    names.map((n) => [n, validName(n) && names.some((o) => o.startsWith(`${n}-from-`)) ? formerCopies(n) : []]),
  );
  const isCopy = new Set([...copies.values()].flat().map((c) => c.name));
  return names
    .filter((n) => mcpSuits.has(n) || !isCopy.has(n))
    .map((name) => {
      const error = held.get(name);
      return {
        name,
        suits: mcpSuits.get(name) ?? [],
        inLibrary: held.has(name),
        copies: copies.get(name) ?? [],
        ...(error === undefined ? {} : { error }),
      };
    });
}

function push(m: Map<string, string[]>, key: string, suit: string): void {
  const list = m.get(key);
  if (list === undefined) m.set(key, [suit]);
  else list.push(suit);
}

export async function cmdLibrary(o: { json?: boolean }): Promise<number> {
  let lib: LibraryJson;
  try {
    lib = buildLibrary();
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    else err(escapeText(message(e)));
    return EXIT.error;
  }
  if (o.json === true) {
    out(JSON.stringify(lib));
    return EXIT.ok;
  }
  const line = (a: string, b: string, suits: string[]): string =>
    `${a}  ${escapeText(b)}  ${suits.length === 0 ? "-" : suits.map(escapeText).join(", ")}`;
  for (const i of lib.items) out(line(i.state === "available" ? `${i.kind} (available)` : i.kind, i.name, i.suits));
  for (const m of lib.mcp) {
    const copies = m.copies.length === 0 ? "" : `  (other copies: ${m.copies.map((c) => escapeText(c.name)).join(", ")})`;
    const error = m.error === undefined ? "" : `  (can't be read: ${escapeText(m.error)})`;
    out(line("mcp", m.name, m.suits) + copies + error);
  }
  if (lib.items.length === 0 && lib.mcp.length === 0) out("the library is empty: suit import <path>");
  return EXIT.ok;
}
