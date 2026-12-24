/**
 * `suit info <kind:name> [--json]`: one item's details.
 *
 * Reads never leave the item's own folder: its tree is walked with `walkTree`,
 * which refuses a link that does. A server shows the names of its env values
 * and headers, never a value; secrets in its command, arguments, folder and
 * address are redacted.
 */

import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parse as parseYaml } from "yaml";
import { homeShown, userHome } from "../../core/home.js";
import { resolveLayers } from "../../core/layers.js";
import type { McpServerV2 } from "../../core/manifest/mcp.js";
import { findLiteralSecrets, redact } from "../../core/manifest/secrets.js";
import type { ManifestV2 } from "../../core/manifest/types.js";
import { readLibraryMcp, sameServer } from "../../core/mcp-library.js";
import { readNote } from "../../core/notes.js";
import { escapeText } from "../../core/review/plan.js";
import { redactTokens } from "../../core/stage.js";
import { listSuitNames, loadSuitDoc } from "../../core/suits.js";
import { walkTree } from "../../core/tree.js";
import { EditError, parseRef, type Ref, type RefKind } from "./edit.js";
import { err, EXIT, message, out } from "./format.js";
import { libraryEntries } from "./library-remove.js";

const MAX_FILES = 500;
const MAX_TEXT = 256 * 1024;

export interface InfoJson {
  state: "ok";
  kind: RefKind;
  name: string;
  /** "suits": a server only suits have. */
  where: "library" | "available" | "suits";
  description?: string;
  path?: string;
  files: { path: string; size: number }[];
  moreFiles: number;
  /** SKILL.md or the .md, without its frontmatter. */
  text?: { path: string; content: string; truncated: boolean };
  /** `from`: the parent the item is inherited from. */
  suits: { name: string; from?: string }[];
  notes: string;
  mcp?: {
    transport: string;
    command?: string;
    args?: string[];
    cwd?: string;
    url?: string;
    envNames: string[];
    headerNames: string[];
    /** Suits whose copy differs from the library's. */
    differsIn: string[];
  };
}

type Details = Pick<InfoJson, "where" | "description" | "path" | "files" | "moreFiles" | "text" | "mcp">;

interface Holder {
  name: string;
  from?: string;
  /** The manifest, when the suit names the item itself. */
  own?: ManifestV2;
}

/** The suits that have the item, themselves or through `extends`. */
function suitsWith({ kind, name }: Ref): Holder[] {
  const wanted = name.toLowerCase();
  const found: Holder[] = [];
  for (const suit of listSuitNames()) {
    try {
      const m = loadSuitDoc(suit).manifest;
      const names = kind === "mcp" ? Object.keys(m.mcp) : m[kind];
      if (names.some((n) => n.toLowerCase() === wanted)) {
        found.push({ name: suit, own: m });
      } else if (m.extends.length > 0) {
        const { origins } = resolveLayers(m.extends, (n) => ({ manifest: loadSuitDoc(n).manifest }));
        const key = Object.keys(origins).find((k) => k.toLowerCase() === `${kind}:${wanted}`);
        if (key !== undefined) found.push({ name: suit, from: origins[key] });
      }
    } catch {
      continue; // a suit that can't be loaded, or whose parents can't
    }
  }
  return found;
}

/** The first `MAX_TEXT` bytes of a text file; undefined for a binary one. */
function readText(file: string): { content: string; truncated: boolean; description?: string } | undefined {
  // A little extra, so a token cut at the limit is still recognised and redacted.
  const buffer = Buffer.alloc(MAX_TEXT + 4096);
  const fd = fs.openSync(file, "r");
  let read = 0;
  let size: number;
  try {
    size = fs.fstatSync(fd).size;
    for (let n = -1; n !== 0 && read < buffer.length; read += n) n = fs.readSync(fd, buffer, read, buffer.length - read, read);
  } finally {
    fs.closeSync(fd);
  }
  if (buffer.subarray(0, read).includes(0)) return undefined;
  // StringDecoder holds back a character cut in two.
  let content = new StringDecoder("utf8").write(buffer.subarray(0, read));
  let description: string | undefined;
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (front !== null) {
    content = content.slice(front[0].length);
    try {
      const d = (parseYaml(front[1], { logLevel: "error" }) as { description?: unknown } | null)?.description;
      if (typeof d === "string" && d !== "") description = redactTokens(d);
    } catch {
      // Unreadable frontmatter: no description.
    }
  }
  content = redactTokens(content);
  const truncated = size > MAX_TEXT;
  if (truncated) content = new StringDecoder("utf8").write(Buffer.from(content).subarray(0, MAX_TEXT));
  return { content, truncated, ...(description === undefined ? {} : { description }) };
}

/** An item's files and main text, from its folder or single file. */
function fileDetails({ kind, name }: Ref, at: string, where: "library" | "available"): Details {
  const root = fs.realpathSync(at);
  const single = fs.statSync(root).isFile();
  const entries = walkTree(root, single ? { logicalName: `${name}.md` } : {});
  const files: { path: string; size: number }[] = [];
  for (const e of entries) {
    if (e.type === "file") files.push({ path: e.path, size: e.size! });
    else if (e.type === "symlink") {
      // A link the walk kept leads inside the folder.
      const st = fs.statSync(path.join(root, e.path));
      if (st.isFile()) files.push({ path: e.path, size: st.size });
    }
  }
  const atRoot = files.map((f) => f.path).filter((p) => !p.includes("/") && p.endsWith(".md"));
  const main = kind === "skills" ? atRoot.find((p) => p === "SKILL.md") : (atRoot.find((p) => p === `${name}.md`) ?? atRoot[0]);
  const read = main === undefined ? undefined : readText(single ? root : path.join(root, main));
  return {
    where,
    ...(read?.description === undefined ? {} : { description: read.description }),
    path: homeShown(at),
    files: files.slice(0, MAX_FILES).map((f) => ({ path: redactTokens(f.path), size: f.size })),
    moreFiles: Math.max(0, files.length - MAX_FILES),
    ...(read === undefined ? {} : { text: { path: main!, content: read.content, truncated: read.truncated } }),
  };
}

function itemDetails(ref: Ref): Details {
  const found = libraryEntries(ref);
  if (found.length > 1) throw new EditError(`${ref.kind}:${ref.name} exists as both '${ref.name}' and '${ref.name}.md'`);
  if (found.length === 1) return fileDetails(ref, found[0], "library");
  const own = path.join(userHome(), ".claude", "skills", ref.name);
  if (ref.kind === "skills" && fs.statSync(own, { throwIfNoEntry: false })?.isDirectory() === true) {
    return fileDetails(ref, own, "available");
  }
  throw new EditError(`there is no ${ref.kind}:${ref.name}`);
}

const HIDDEN = "<redacted>";
/** A `${…}` reference is a name, not a value. */
const hide = (v: string): string => (v === "" || /^\$\{[^}]+\}$/.test(v) ? v : HIDDEN);

/** Every address in `s` without its user, query values and fragment. */
function scrubUrls(s: string): string {
  return s.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (url) =>
    url
      .replace(/^([^:]+:\/\/)([^/?#]*)@/, (_, scheme: string, user: string) => `${scheme}${hide(user)}@`)
      .replace(/([?&][^=&#]*=)([^&#]*)/g, (_, key: string, value: string) => key + hide(value))
      .replace(/#(?!\{)(.+)$/, (_, fragment: string) => `#${hide(fragment)}`),
  );
}

/** `Name: value` with the value hidden. */
const headerLine = (s: string): string => s.replace(/^([^:]*:\s*)([\s\S]*)$/, (_, n: string, v: string) => n + hide(v));
/** `NAME=value` with the value hidden. */
const envLine = (s: string): string => s.replace(/^([^=]*=)([\s\S]*)$/, (_, n: string, v: string) => n + hide(v));

/** Header and env values given as arguments, which the literal-secret check does not all know. */
function scrubArgs(args: string[]): string[] {
  return args.map((a, i) => {
    const before = args[i - 1];
    if (before === "-H" || before === "--header") return headerLine(a);
    if (before === "-e" || before === "--env") return envLine(a);
    const joined = /^(--header=|--env=)([\s\S]*)$/.exec(a);
    if (joined !== null) return joined[1] + (joined[1] === "--env=" ? envLine : headerLine)(joined[2]);
    return scrubUrls(a);
  });
}

/** What may be shown of a server: the names of its values, and the rest redacted. */
function shown(name: string, server: McpServerV2): Omit<NonNullable<InfoJson["mcp"]>, "differsIn"> {
  const manifest: ManifestV2 = {
    version: 2,
    name: "info",
    tags: [],
    extends: [],
    skills: [],
    commands: [],
    agents: [],
    rules: [],
    mcp: { [name]: server },
    hooks: [],
    permissions: {},
    x: {},
  };
  const safe = redact(manifest, findLiteralSecrets(manifest)).mcp[name];
  const text = (s: string): string => redactTokens(scrubUrls(s));
  if (safe.transport !== "stdio") {
    return { transport: safe.transport, url: text(safe.url), envNames: [], headerNames: Object.keys(safe.headers).map(redactTokens) };
  }
  return {
    transport: safe.transport,
    command: text(safe.command),
    args: scrubArgs(safe.args).map(redactTokens),
    ...(safe.cwd === undefined ? {} : { cwd: text(homeShown(safe.cwd)) }),
    envNames: Object.keys(safe.env).map(redactTokens),
    headerNames: [],
  };
}

/** The library's server, else the first defining suit's. */
function serverDetails(name: string, holders: Holder[]): Details {
  const library = readLibraryMcp(name);
  const copies = holders.flatMap((h) => {
    const key = Object.keys(h.own?.mcp ?? {}).find((n) => n.toLowerCase() === name.toLowerCase());
    return key === undefined ? [] : [{ suit: h.name, server: h.own!.mcp[key] }];
  });
  const server = library ?? copies[0]?.server;
  if (server === undefined) throw new EditError(`there is no mcp:${name}`);
  return {
    where: library === undefined ? "suits" : "library",
    ...(library === undefined ? {} : { path: homeShown(libraryEntries({ kind: "mcp", name })[0]) }),
    files: [],
    moreFiles: 0,
    mcp: {
      ...shown(name, server),
      differsIn: library === undefined ? [] : copies.filter((c) => !sameServer(c.server, library)).map((c) => c.suit),
    },
  };
}

export function buildInfo(ref: Ref): InfoJson {
  const holders = suitsWith(ref);
  const details = ref.kind === "mcp" ? serverDetails(ref.name, holders) : itemDetails(ref);
  return {
    state: "ok",
    kind: ref.kind,
    name: ref.name,
    ...details,
    suits: holders.map((h) => ({ name: h.name, ...(h.from === undefined ? {} : { from: h.from }) })),
    notes: readNote(ref.kind, ref.name),
  };
}

function print(i: InfoJson): void {
  const line = (label: string, value: string): void => out(`${label}: ${escapeText(value)}`);
  const block = (title: string, body: string): void => {
    out(`${escapeText(title)}:`);
    for (const l of body.replace(/\n$/, "").split("\n")) out(`  ${escapeText(l)}`);
  };
  out(`${escapeText(`${i.kind}:${i.name}`)} (${i.where === "suits" ? "only in suits" : i.where})`);
  if (i.description !== undefined) line("description", i.description);
  if (i.path !== undefined) line("path", i.path);
  line("suits", i.suits.map((s) => (s.from === undefined ? s.name : `${s.name} (from ${s.from})`)).join(", ") || "-");
  const m = i.mcp;
  if (m !== undefined) {
    line("transport", m.transport);
    if (m.command !== undefined) line("command", [m.command, ...(m.args ?? [])].join(" "));
    if (m.cwd !== undefined) line("cwd", m.cwd);
    if (m.url !== undefined) line("url", m.url);
    if (m.envNames.length > 0) line("env", m.envNames.join(", "));
    if (m.headerNames.length > 0) line("headers", m.headerNames.join(", "));
    if (m.differsIn.length > 0) line("differs in", m.differsIn.join(", "));
  }
  if (i.files.length > 0) {
    out("files:");
    for (const f of i.files) out(`  ${escapeText(f.path)}  ${f.size}`);
    if (i.moreFiles > 0) out(`  and ${i.moreFiles} more`);
  }
  if (i.notes !== "") block("notes", i.notes);
  if (i.text !== undefined) block(`${i.text.path}${i.text.truncated ? " (truncated)" : ""}`, i.text.content);
}

export async function cmdInfo(refArg: string, o: { json?: boolean }): Promise<number> {
  try {
    const info = buildInfo(parseRef(refArg, "suit info"));
    if (o.json === true) out(JSON.stringify(info));
    else print(info);
    return EXIT.ok;
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    else err(escapeText(message(e)));
    return EXIT.error;
  }
}
