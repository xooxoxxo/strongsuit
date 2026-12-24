/**
 * MCP servers in the library: `<home>/library/mcp/<name>.yaml`, one server per
 * file, with the same fields as in a suit. A suit keeps its own copy; the
 * library copy is what remains when a suit drops the server. Files are 0600,
 * written whole, and never replaced with different settings.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";
import { withFileLock } from "./fslock.js";
import { canonicalJson } from "./hash.js";
import { libraryDir } from "./home.js";
import { parseMcpMap, type McpServerV2 } from "./manifest/mcp.js";
import { serializeMcp } from "./manifest/serialize.js";
import { checkName, ManifestError } from "./manifest/types.js";
import { yamlErrorText } from "./suits.js";

const EXT = ".yaml";
const FIELDS: readonly string[] = ["type", "command", "args", "env", "cwd", "gateway", "url", "headers"];

/** A server that does not parse or validate. Its message never carries anything from the file. */
class InvalidServer extends Error {}

/**
 * Validates one server document. The validator's own messages quote names from
 * the file (a mistyped env, header or field name can be a secret), so only a
 * known field name is repeated.
 */
function parseServer(name: string, doc: unknown, where: string): McpServerV2 {
  try {
    return parseMcpMap({ [name]: doc }, where)[name];
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    const prefix = `mcp.${name}.`;
    const key = err.field.startsWith(prefix) ? err.field.slice(prefix.length).split(/[.[]/)[0] : "";
    const what = key === "" ? "invalid server settings" : FIELDS.includes(key) ? `invalid server settings in '${key}'` : "unknown field";
    throw new InvalidServer(`${where}: ${what}`);
  }
}

export function mcpLibraryDir(): string {
  return path.join(libraryDir(), "mcp");
}

function mcpFile(name: string): string {
  checkName(name, "mcp name", "library");
  return path.join(mcpLibraryDir(), `${name}${EXT}`);
}

function statOrUndefined(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** True when there is a regular file, false when there is nothing; throws on a link or anything else. */
function present(file: string): boolean {
  const st = statOrUndefined(file);
  if (st === undefined) return false;
  if (st.isSymbolicLink()) throw new Error(`${file} is a link, which isn't allowed here`);
  if (!st.isFile()) throw new Error(`${file} is not a file`);
  return true;
}

/** The library's copy of a server, or undefined. Throws on a link or a file that does not parse. */
export function readLibraryMcp(name: string): McpServerV2 | undefined {
  const file = mcpFile(name);
  if (!present(file)) return undefined;
  const text = fs.readFileSync(file, "utf8");
  let doc: unknown;
  try {
    // The parser's errors and warnings quote the line, which can hold a literal secret.
    doc = parse(text, { logLevel: "error" });
  } catch (err) {
    throw new InvalidServer(`${file}: ${yamlErrorText(err)}`);
  }
  return parseServer(name, doc, file);
}

/** Every `*.yaml` in the MCP library, sorted; one that can't be read carries why. */
export function listLibraryMcp(): { name: string; error?: string }[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(mcpLibraryDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((e) => e.endsWith(EXT) && !e.startsWith("."))
    .map((e) => e.slice(0, -EXT.length))
    .sort()
    .map((name) => {
      try {
        readLibraryMcp(name);
        return { name };
      } catch (err) {
        return { name, error: (err as Error).message };
      }
    });
}

/** Two parsed servers with the same settings, whatever their key order. */
export function sameServer(a: McpServerV2, b: McpServerV2): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** Makes the library dir, 0700. A linked dir is the user's own and keeps its mode. */
function ensureDir(): void {
  const dir = mcpLibraryDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isSymbolicLink()) fs.chmodSync(dir, 0o700);
}

function writeNew(file: string, text: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Writes `name` unless it holds something else; true when it now holds `s`. */
function store(name: string, s: McpServerV2): boolean {
  const file = mcpFile(name);
  const doc = serializeMcp(s);
  // Refuse an in-memory server that would not load back, and compare what would.
  const wanted = parseServer(name, doc, "<memory>");
  ensureDir();
  return withFileLock(file, () => {
    if (present(file)) return sameServer(readLibraryMcp(name)!, wanted);
    writeNew(file, stringify(doc, { aliasDuplicateObjects: false }));
    return true;
  });
}

/** Saves a server under `name`. A no-op when the library already holds these settings. */
export function saveLibraryMcp(name: string, s: McpServerV2): void {
  if (!store(name, s)) {
    throw new Error(`the library already has '${name}' with different settings`);
  }
}

/** `store`, counting a file that does not parse as holding something else. A link still throws. */
function keepAs(name: string, s: McpServerV2): boolean {
  const file = mcpFile(name);
  if (present(file)) {
    try {
      readLibraryMcp(name);
    } catch (err) {
      if (err instanceof InvalidServer) return false;
      throw err;
    }
  }
  return store(name, s);
}

/** Keeps a suit's server. Returns the library name now holding exactly these settings. */
export function keepServer(suit: string, name: string, s: McpServerV2): string {
  return keepAs(name, s) ? name : keepCopy(suit, name, s);
}

/** Keeps `s` as `suit`'s copy of `name`, never as `name` itself. Returns the library name. */
export function keepCopy(suit: string, name: string, s: McpServerV2): string {
  const own = `${name}-from-${suit}`;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? own : `${own}-${n}`;
    // `mcpFile` throws once the candidate is no longer a name (over 128 characters).
    if (keepAs(candidate, s)) return candidate;
  }
}

/**
 * The library's readable `<name>-from-<suit>[-n]` copies. A trailing `-n` is a
 * counter only when the copy without it exists; otherwise it is part of the
 * suit's name.
 */
export function formerCopies(name: string): { name: string; suit: string }[] {
  checkName(name, "mcp name", "library");
  const prefix = `${name}-from-`;
  const all = listLibraryMcp();
  const held = new Set(all.map((e) => e.name));
  return all
    .filter((e) => e.error === undefined && e.name.startsWith(prefix))
    .map((e) => {
      const rest = e.name.slice(prefix.length);
      const numbered = /^(.+)-([2-9]|[1-9]\d+)$/.exec(rest);
      const suit = numbered !== null && held.has(prefix + numbered[1]) ? numbered[1] : rest;
      return { name: e.name, suit };
    });
}

/**
 * Every entry named `<server>-from-<suit>[-n]`, readable or not. By name, not by
 * parsed suit: `-from-web-2` can be suit `web-2`'s copy or `web`'s second one.
 */
export function suitCopies(suit: string): { name: string; server: string; error?: string }[] {
  const literal = suit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const own = new RegExp(`^(.+)-from-${literal}(?:-(?:[2-9]|[1-9]\\d+))?$`);
  return listLibraryMcp().flatMap((e) => {
    const server = own.exec(e.name)?.[1];
    return server === undefined ? [] : [{ ...e, server }];
  });
}
