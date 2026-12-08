/**
 * The review plan (plan Task 14): every item of a staged suit the owner
 * approves or rejects, and how each is printed.
 *
 * Items come only from the stage (the redacted manifest and the staged
 * trees), never from the live library. Owners the stage holds inactive are
 * left out; `stage.inactive` itself is not touched, so later steps still see
 * them. Each item's hash is the sha256 of its detail, so anything that
 * changes what the reviewer is shown (a file, the exact command, a
 * dependency resolution) asks again (D5).
 *
 * Details are tied to bytes and can't be forged: a file header carries its
 * mode, line count, size and sha256, and every line of untrusted text (file
 * content, a link target, server JSON, a multi-line hook command or record
 * value) is prefixed `| `.
 *
 * Rendering keeps the layout of legacy `src/review.ts` (risk label and key,
 * dim reason, indented detail) but not its detail format, and escapes control
 * and invisible characters in every text it prints, so a manifest can't
 * repaint the terminal or hide what is being approved.
 */

import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import type { DepRecord } from "../deps/detect.js";
import { CLOSURE_CHANGED, MIN_RELEASE_AGE_DAYS } from "../deps/resolve.js";
import { canonicalJson, sha256Hex } from "../hash.js";
import { commandNotes, shellSpans } from "../launch-rules.js";
import { formatHookV2 } from "../manifest/hooks.js";
import { narrowsOrEqual, newlyGrants, type Permissions } from "../manifest/permissions.js";
import { serializeManifestV2 } from "../manifest/serialize.js";
import { HARNESSES, type McpServerV2 } from "../manifest/types.js";
import { foreignReason, nativeHookElements, nativeHookIds, nativeItem, readNativeHooks } from "../native-hooks.js";
import type { Snapshot } from "../snapshot-types.js";
import type { Stage, StagedTree } from "../stage.js";
import { walkTree } from "../tree.js";

export type ItemType = "file" | "mcp" | "hook" | "xhook" | "x" | "permissions" | "settings" | "manifest";
export type RiskClass = "red" | "orange" | "yellow";

export interface ReviewItemV2 {
  key: string;
  type: ItemType;
  risk: RiskClass;
  reason: string;
  /** What is being approved, in full. Never truncated. */
  detail: string;
  /** sha256 hex of `detail`. */
  hash: string;
  /** Rejecting it refuses the snapshot (spec gap 8). */
  restriction: boolean;
}

const FILE_KINDS = ["skills", "commands", "agents", "rules"] as const;
/** A NUL byte in this many leading bytes marks a file as binary. */
const BINARY_PROBE = 8192;

const REASONS = {
  markdown: "instructions the agent will follow",
  bundled: "bundled files the agent may run",
  mcp: "starts a process or contacts a network service",
  hook: "runs an arbitrary command on your machine",
  xhook: "a native hook: runs a command on your machine",
  x: "harness-native settings, passed through as written",
  permissionsLimit: "limits what the agent and its subagents may do",
  permissionsChange: "changes what the agent and its subagents may do",
  settings: "changes what the session can see, reach or swap to",
  manifest: "pulls in other suits or sets the model",
} as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** "limits" only when the value grants nothing an empty one doesn't and holds no `allow` or `full`. */
function permissionsReason(p: Permissions): string {
  return narrowsOrEqual({}, p) && !newlyGrants({}, p) ? REASONS.permissionsLimit : REASONS.permissionsChange;
}

/** Indented JSON with keys sorted at every depth. */
function pretty(v: unknown): string {
  return JSON.stringify(JSON.parse(canonicalJson(v)), null, 2);
}

function make(key: string, type: ItemType, risk: RiskClass, reason: string, detail: string, restriction: boolean): ReviewItemV2 {
  return { key, type, risk, reason, detail, hash: sha256Hex(detail), restriction };
}

const isMd = (p: string): boolean => p.toLowerCase().endsWith(".md");

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Each line of untrusted text prefixed `| `, so it can't pose as a header or a record line. */
function quoted(text: string): string[] {
  return text.split("\n").map((l) => `| ${l}`);
}

/** `label value` when the value is one line, else `label` then the value quoted. */
function field(label: string, value: string): string[] {
  return value.includes("\n") ? [label, ...quoted(value)] : [`${label} ${value}`];
}

/** A path in a header: one line, whatever the file name holds. */
const headerPath = (p: string): string => (p.includes("\n") || p.includes("\r") ? JSON.stringify(p) : p);

/** The text of `data`, or undefined when it is binary (a NUL early on, or not valid UTF-8). */
function textOf(data: Buffer): string | undefined {
  if (data.subarray(0, BINARY_PROBE).includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
}

/** The detail of a staged tree, and whether every entry is plain, non-executable markdown. */
function treeDetail(t: StagedTree): { detail: string; markdownOnly: boolean } {
  const single = fs.lstatSync(t.root).isFile();
  let markdownOnly = true;
  const blocks: string[] = [];
  for (const e of t.entries) {
    const at = headerPath(e.path);
    if (e.type === "dir") {
      blocks.push(`--- ${at} (dir)`);
    } else if (e.type === "symlink") {
      if (!isMd(e.path) || !isMd(e.target ?? "")) markdownOnly = false;
      blocks.push([`--- ${at} (link)`, ...quoted(`-> ${e.target ?? ""}`)].join("\n"));
    } else {
      if (!isMd(e.path) || e.mode !== "644") markdownOnly = false;
      const file = single ? t.root : path.join(t.root, ...e.path.split("/"));
      const data = fs.readFileSync(file);
      // The stage is private, but its bytes are what was hashed: fail closed.
      if (sha256Hex(data) !== e.sha256) throw new Error(`${t.kind}:${t.name}/${e.path}: staged file changed after staging`);
      // Header carries the size and digest, so the detail changes with any byte.
      const text = textOf(data);
      const size = plural(data.length, "byte");
      if (text === undefined) {
        blocks.push(`--- ${at} (${e.mode}, binary, ${size}, sha256 ${e.sha256})`);
      } else {
        // A final newline ends the last line; it doesn't start another.
        const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
        const head = `--- ${at} (${e.mode}, ${plural(lines.length, "line")}, ${size}, sha256 ${e.sha256})`;
        blocks.push([head, ...lines.map((l) => `| ${l}`)].join("\n"));
      }
    }
  }
  return { detail: blocks.join("\n"), markdownOnly };
}

/**
 * What the manifest says about a floating package: the command's words up to
 * and including the package (or the program it names), else all of them.
 */
function manifestSays(d: DepRecord, words: string[]): string {
  const at = words.indexOf(d.bin ?? d.spec, 1);
  return (at < 0 ? words : words.slice(0, at + 1)).join(" ");
}

/**
 * The head line of a floating record review pinned (D2): the pin, how it was
 * chosen and what the manifest says. A moved pin changes it.
 */
function floatingHead(d: DepRecord, words: string[]): string[] {
  // The spec after the name, its extras and an `@`: empty, `latest` or a range.
  const rest = d.spec.slice(d.name!.length).replace(/^\[[^\]]*\]/, "").replace(/^@/, "");
  const range = rest === "" || rest === "latest" ? "" : ` matching '${rest}'`;
  const how = `newest release${range} at least ${MIN_RELEASE_AGE_DAYS} days old`;
  return field(`${d.kind} ${d.name} ${d.version}`, `(${how}; the manifest says '${manifestSays(d, words)}')`);
}

/** One block per dependency record: everything its approval rests on. `words`: the owner's command, for a floating record. */
function depLines(d: DepRecord, words: string[]): string[] {
  const out = d.floating === true && d.status === "pinned" && d.version !== undefined ? floatingHead(d, words) : field(`dependency ${d.kind}`, d.spec);
  if (d.resolvedPath !== undefined) out.push(...field("  resolved", d.resolvedPath));
  if (d.digest !== undefined) out.push(...field("  digest", d.digest));
  if (d.artifact !== undefined) {
    out.push(...field(`  copy tree ${d.artifact.treeHash}, runs`, d.artifact.entry));
    for (const c of d.closure ?? []) out.push(...field("  package", `${c.name}@${c.version} ${c.integrity} published ${c.publishedAt}`));
    out.push("  install scripts not run");
  }
  if (d.ageOverride === true) out.push("  younger than 5 days: allowed by --allow-young-deps");
  if (d.closureChange !== undefined) {
    out.push(`  ${CLOSURE_CHANGED}`);
    for (const a of d.closureChange.added) out.push(...field("  +", a));
    for (const r of d.closureChange.removed) out.push(...field("  -", r));
  }
  return out;
}

/** A hook line's words, or the line as one word when it can't be split. */
function hookWords(command: string): string[] {
  try {
    return shellSpans(command).map((w) => w.text);
  } catch {
    return [command];
  }
}

/**
 * `head`, then the owner's dependency records, then `notes` (D5). A
 * multi-line head (a hook command with a newline) goes under `label` with
 * every line quoted.
 */
function withDeps(label: string, head: string, owner: string, deps: DepRecord[], words: string[], notes: string[] = []): string {
  const lines = head.includes("\n") ? [label, ...quoted(head)] : [head];
  for (const d of deps) if (d.owner === owner) lines.push(...depLines(d, words));
  for (const n of notes) lines.push(...field("note:", n));
  return lines.join("\n");
}

/**
 * An MCP server's detail (D5: the exact command is what is approved):
 * `server: <name as JSON>`, the server in full as JSON (command, args, cwd,
 * env names with their values as written), its records, then the review
 * notes for its arguments. JSON escapes quotes and line ends, so every
 * value prints on its own line and in full.
 */
function serverDetail(name: string, server: McpServerV2, owner: string, deps: DepRecord[]): string {
  const notes = server.transport === "stdio" ? commandNotes(server.command, server.args, server.cwd) : [];
  const words = server.transport === "stdio" ? [server.command, ...server.args] : [];
  return withDeps(`server: ${JSON.stringify(name)}`, pretty(server), owner, deps, words, notes);
}

/** Review items for everything in the stage that isn't in `stage.inactive`. */
export function buildPlan(stage: Stage): ReviewItemV2[] {
  const m = stage.manifest;
  const off = new Set(stage.inactive.map((i) => i.key));
  const items: ReviewItemV2[] = [];
  const push = (item: ReviewItemV2): void => {
    if (!off.has(item.key)) items.push(item);
  };

  for (const kind of FILE_KINDS) {
    for (const name of m[kind]) {
      const key = `${kind}:${name}`;
      const t = stage.trees[key];
      if (off.has(key)) continue;
      if (t === undefined) throw new Error(`${key}: listed and active, but the stage has no tree for it`);
      const { detail, markdownOnly } = treeDetail(t);
      push(make(key, "file", markdownOnly ? "yellow" : "orange", markdownOnly ? REASONS.markdown : REASONS.bundled, detail, false));
    }
  }

  for (const name of Object.keys(m.mcp)) {
    const key = `mcp:${name}`;
    push(make(key, "mcp", "orange", REASONS.mcp, serverDetail(name, m.mcp[name], key, stage.deps), false));
  }

  if (stage.hookIds.length !== m.hooks.length) {
    throw new Error(`stage has ${stage.hookIds.length} hook ids for ${m.hooks.length} hooks`);
  }
  m.hooks.forEach((h, i) => {
    const key = `hook:${stage.hookIds[i]}`;
    push(make(key, "hook", "red", REASONS.hook, withDeps("hook:", formatHookV2(h), key, stage.deps, hookWords(h.command)), !h.optional));
  });

  for (const h of HARNESSES) {
    const block = m.x[h];
    if (block === undefined) continue;
    const rest: Record<string, unknown> = {};
    for (const k of Object.keys(block)) if (k !== "hooks") rest[k] = block[k];
    const hooks = Object.prototype.hasOwnProperty.call(block, "hooks") ? block.hooks : undefined;
    // Each native hook: its element as written, then each command's records (owner `<item>:<k>`).
    const ids = stage.xHookIds[h] ?? nativeHookIds(stage.suit, hooks);
    const { commands } = readNativeHooks(h, hooks, ids);
    nativeHookElements(hooks).forEach(({ event, el }, n) => {
      const key = nativeItem(h, ids[n]);
      const lines = [event === undefined ? pretty(el) : `event: ${JSON.stringify(event)}\n${pretty(el)}`];
      for (const c of commands) {
        if (c.item !== key) continue;
        for (const d of stage.deps) if (d.owner === c.owner) lines.push(...depLines(d, hookWords(c.command)));
      }
      push(make(key, "xhook", "red", h === "claude" ? REASONS.xhook : foreignReason(h), lines.join("\n"), true));
    });
    if (isPlainObject(hooks)) {
      // An event whose value isn't a list has no native hooks: it stays passthrough settings.
      const left: Record<string, unknown> = {};
      for (const event of Object.keys(hooks).sort()) if (!Array.isArray(hooks[event])) left[event] = hooks[event];
      if (Object.keys(left).length > 0) rest.hooks = left;
    } else if (hooks !== undefined && !Array.isArray(hooks)) {
      rest.hooks = hooks;
    }
    if (Object.keys(rest).length > 0) push(make(`x:${h}`, "x", "red", REASONS.x, pretty(rest), true));
  }

  if (Object.keys(m.permissions).length > 0) {
    push(make("permissions", "permissions", "red", permissionsReason(m.permissions), pretty(m.permissions), true));
  }

  const settings: string[] = [];
  if (m.inherit !== undefined) settings.push(`inherit: ${m.inherit}`);
  if (m.gateway !== undefined) settings.push(`gateway: ${m.gateway}`);
  if (m.control_server !== undefined) settings.push(`control_server: ${m.control_server}`);
  if (m.auto_swap !== undefined) settings.push(`auto_swap: ${m.auto_swap}`);
  if (settings.length > 0) push(make("settings", "settings", "red", REASONS.settings, settings.join("\n"), true));

  if (m.extends.length > 0 || m.model !== undefined) {
    const doc = serializeManifestV2(m);
    const picked: Record<string, unknown> = {};
    if (doc.extends !== undefined) picked.extends = doc.extends;
    if (doc.model !== undefined) picked.model = doc.model;
    push(make("manifest", "manifest", "orange", REASONS.manifest, pretty(picked), false));
  }

  return items;
}

/**
 * The plan of a published snapshot: `buildPlan` over its approved manifest,
 * trees (walked again with `walkTree`), hook ids, dependency records and
 * inactive list. It gives the details the lock's hashes were taken from, so
 * the lock holds hashes only (D7). The snapshot must be loaded and verified
 * (`loadSnapshot`) first.
 */
export function planOfSnapshot(snap: Snapshot): ReviewItemV2[] {
  const trees: Record<string, StagedTree> = Object.create(null);
  for (const [key, t] of Object.entries(snap.trees)) {
    const single = fs.lstatSync(t.root).isFile();
    const entries = walkTree(t.root, single ? { logicalName: path.basename(t.root) } : {});
    trees[key] = { kind: t.kind, name: t.name, root: t.root, entries, hash: t.hash };
  }
  const { manifest, hookIds, deps, inactive, sourceManifestHash } = snap.body;
  // A snapshot from before native hook ids has none stored: they are the suit's own, `<suit>.<n>`.
  const xHookIds = snap.body.xHookIds ?? {};
  const stage: Stage = {
    dir: "",
    suit: snap.ref.suit,
    origin: "unknown",
    manifest,
    sourceManifestHash,
    trees,
    hookIds,
    xHookIds,
    deps,
    inactive: inactive.map((i) => ({ ...i })),
    warnings: [],
  };
  return buildPlan(stage);
}

/**
 * Control characters (Cc), invisible format characters (Cf: direction marks
 * and overrides, zero-width characters, the BOM, soft hyphen, tag
 * characters), lone surrogates, line and paragraph separators, and the backslash itself, so an
 * escape in the output can't be forged by the input.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\\]/gu;

/** One line of untrusted text, safe to print: every unsafe character shown as an escape. */
export function escapeText(s: string): string {
  return s.replace(UNSAFE, (c) => {
    if (c === "\\") return "\\\\";
    if (c === "\t") return "\\t";
    if (c === "\r") return "\\r";
    if (c === "\n") return "\\n";
    const code = c.codePointAt(0)!;
    if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
    if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, "0")}`;
    return `\\u{${code.toString(16)}}`;
  });
}

/**
 * A file path, safe to print. Like `escapeText`, except that where `sep` is
 * the backslash (Windows) each separator prints as one backslash, so the
 * path can be copied. Every segment is still escaped through `escapeText`;
 * Windows names can't hold control characters, so a separator followed by
 * a segment can't be read as an escape of one.
 */
export function escapePath(p: string, sep: string = path.sep): string {
  if (sep !== "\\") return escapeText(p);
  return p.split("\\").map(escapeText).join("\\");
}

const RISK_LABEL: Record<RiskClass, string> = {
  red: chalk.red("RED"),
  orange: chalk.yellow("ORANGE"),
  yellow: chalk.dim("YELLOW"),
};

/** Everything the reviewer is told about one item, ready to print. */
export function renderItem(i: ReviewItemV2): string {
  const mark = i.restriction ? `  ${chalk.dim("(restriction: rejecting it refuses the suit)")}` : "";
  const head = `${RISK_LABEL[i.risk]}  ${escapeText(i.key)}${mark}`;
  const why = chalk.dim(`  ${escapeText(i.reason)}`);
  const body = i.detail
    .split("\n")
    .map((line) => `    ${escapeText(line)}`)
    .join("\n");
  return `${head}\n${why}\n${body}`;
}

/** A one-line overview of what the suit contains, by risk. */
export function renderOverview(items: ReviewItemV2[]): string {
  if (items.length === 0) return "Nothing to review.";
  const counts = new Map<RiskClass, number>();
  for (const i of items) counts.set(i.risk, (counts.get(i.risk) ?? 0) + 1);
  const parts = (["red", "orange", "yellow"] as const)
    .filter((risk) => counts.has(risk))
    .map((risk) => `${counts.get(risk)} ${RISK_LABEL[risk]}`);
  return `Reviewing ${items.length} component${items.length === 1 ? "" : "s"}: ${parts.join(", ")}`;
}
