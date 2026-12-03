/**
 * The built suit and the compile input (plan Task 20).
 *
 * `buildSuit` joins a resolved suit with its layers' reviewed snapshots:
 * every tree comes from the snapshot of the layer it resolved to, never from
 * the live library. `makeCompileInput` adds what one launch needs (harness,
 * entry point, model, what the assessment skipped, the ambient inventory,
 * launch arguments) plus `launch`, the command each active consumer runs,
 * and hashes it all as the compile cache key.
 *
 * Launch (decision Q1): a prefetched package runs from its copy in the
 * dependency store, a script inside a suit tree runs from the artifact, and
 * everything else is unchanged. Adapters launch from `launch` only.
 */

import path from "node:path";
import type { AmbientInventory, EntryPoint } from "./adapter.js";
import type { DepRecord } from "./deps/detect.js";
import { digestOf } from "./hash.js";
import { depsDir } from "./home.js";
import type { ResolvedSuit } from "./layers.js";
import type { FileKind, Harness } from "./manifest/types.js";
import type { Snapshot } from "./snapshot-types.js";

/** Stands for the compiled artifact dir in `launch`; Task 22 replaces it. */
export const ARTIFACT_VAR = "${STRONGSUIT_ARTIFACT}";

export interface BuiltSuit {
  resolved: ResolvedSuit;
  /** `<kind>:<name>` → the reviewed tree, from the snapshot of `layer`. */
  trees: Record<string, { kind: FileKind; name: string; root: string; hash: string; layer: string }>;
  deps: DepRecord[];
  inactive: { key: string; reason: string }[];
  /** `digestOf({ manifest, trees: key → hash, deps, hookOrigins })`. */
  hash: string;
  clashes: string[];
}

export interface CompileInput {
  suit: BuiltSuit;
  harness: Harness;
  harnessVersion: string;
  adapterVersion: string;
  entryPoint: EntryPoint;
  model?: string;
  skipped: { key: string; reason: string }[];
  ambient: AmbientInventory;
  /** Passed through to the harness, in order. */
  launchArgs: string[];
  /**
   * Owner → what to run; may contain `${STRONGSUIT_ARTIFACT}`. An MCP server
   * is a program and its arguments; a hook is a shell command line in
   * `command`, with `args` empty.
   */
  launch: Record<string, { command: string; args: string[] }>;
  /** Every field except the suit's tree roots, `launchArgs` in order. */
  hash: string;
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];

function has(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** The snapshot's tree for `<kind>:<name>`; a name that differs only by case counts (layers fold case). */
function treeIn(snap: Snapshot, kind: FileKind, name: string): Snapshot["trees"][string] | undefined {
  const key = `${kind}:${name}`;
  if (has(snap.trees, key)) return snap.trees[key];
  const folded = key.toLowerCase();
  const k = Object.keys(snap.trees).find((t) => t.toLowerCase() === folded);
  return k === undefined ? undefined : snap.trees[k];
}

/**
 * Builds the suit `resolved` describes from the reviewed `snapshots` (layer
 * name → snapshot). Each tree comes from its origin layer; an earlier layer
 * with a different tree for the same key is a clash (`strict` throws).
 * `deps` keeps the records of the merged suit's owners, each from its own
 * layer; `inactive` is the layers' inactive owners that the merged suit
 * doesn't have active. Throws when a snapshot is missing, a listed component
 * has no tree, or a consumer runs a script from a tree other than the one it
 * was reviewed with.
 */
export function buildSuit(resolved: ResolvedSuit, snapshots: Record<string, Snapshot>, opts: { strict?: boolean } = {}): BuiltSuit {
  const snap = (layer: string): Snapshot => {
    if (!has(snapshots, layer)) throw new Error(`layer '${layer}': no reviewed snapshot`);
    return snapshots[layer];
  };
  const m = resolved.manifest;

  // Trees, from each key's origin layer.
  const trees: BuiltSuit["trees"] = Object.create(null);
  const clashes: string[] = [];
  for (const kind of FILE_KINDS) {
    for (const name of m[kind]) {
      const key = `${kind}:${name}`;
      const layer = resolved.origins[key];
      if (layer === undefined) throw new Error(`${key}: no origin layer`);
      const t = treeIn(snap(layer), kind, name);
      if (t === undefined) throw new Error(`${key}: the snapshot of ${layer} has no tree for it`);
      trees[key] = { kind, name, root: t.root, hash: t.hash, layer };
      for (const earlier of resolved.alsoIn[key] ?? []) {
        const other = treeIn(snap(earlier), kind, name);
        if (other === undefined || other.hash === t.hash) continue;
        const clash = `${key} differs between ${earlier} and ${layer}; using ${layer}`;
        if (opts.strict === true) throw new Error(clash);
        if (!clashes.includes(clash)) clashes.push(clash);
      }
    }
  }

  // The owners the merged suit has, and the layer each comes from. Server
  // names fold case across layers; hook ids are per occurrence and layer.
  const mcpShown: Record<string, string> = Object.create(null);
  for (const n of Object.keys(m.mcp)) mcpShown[n.toLowerCase()] = n;
  const ownerLayer = (owner: string): string | undefined => {
    if (owner.startsWith("mcp:")) {
      const shown = mcpShown[owner.slice("mcp:".length).toLowerCase()];
      return shown === undefined ? undefined : resolved.origins[`mcp:${shown}`];
    }
    const at = resolved.hookOrigins.findIndex((h) => `hook:${h.id}` === owner);
    return at === -1 ? undefined : resolved.hookOrigins[at].layer;
  };

  const deps: DepRecord[] = [];
  const seen = new Set<string>();
  for (const layer of resolved.layers) {
    for (const d of snap(layer).body.deps) {
      const from = ownerLayer(d.owner);
      if (from === undefined || seen.has(d.key)) continue;
      // An MCP server name can be in several layers; only its origin's records count.
      if (d.owner.startsWith("mcp:") && from !== layer) continue;
      seen.add(d.key);
      deps.push(d);
    }
  }

  // A script inside a suit tree is covered by that tree's hash: the tree the
  // suit uses must be the one reviewed with the consumer.
  for (const d of deps) {
    if (d.kind !== "script" || d.inTree === undefined) continue;
    const treeKey = d.inTree.slice(0, d.inTree.indexOf("/"));
    const from = ownerLayer(d.owner)!;
    const used = Object.keys(trees).find((k) => k.toLowerCase() === treeKey.toLowerCase());
    const reviewed = snap(from).trees[treeKey];
    if (used === undefined || reviewed === undefined || trees[used].hash !== reviewed.hash) {
      const usedLayer = used === undefined ? "no" : `${trees[used].layer}'s`;
      throw new Error(`${d.owner} runs ${d.inTree}, reviewed with ${from}'s tree, but the suit uses ${usedLayer}`);
    }
  }

  const active = new Set([
    ...Object.keys(trees),
    ...Object.keys(m.mcp).map((n) => `mcp:${n}`),
    ...resolved.hookOrigins.map((h) => `hook:${h.id}`),
  ].map((k) => k.toLowerCase()));
  const inactiveByKey = new Map<string, { key: string; reason: string }>();
  for (const layer of resolved.layers) {
    for (const i of snap(layer).body.inactive) {
      if (active.has(i.key.toLowerCase())) continue;
      inactiveByKey.set(i.key, { key: i.key, reason: i.reason });
    }
  }

  const treeHashes: Record<string, string> = Object.create(null);
  for (const key of Object.keys(trees)) treeHashes[key] = trees[key].hash;
  const hash = digestOf({ manifest: m, trees: treeHashes, deps, hookOrigins: resolved.hookOrigins });
  return { resolved, trees, deps, inactive: [...inactiveByKey.values()], hash, clashes };
}

// ---------------------------------------------------------------- launch

function isAbsolutePath(p: string): boolean {
  return path.posix.isAbsolute(p) || path.win32.isAbsolute(p);
}

/** The prefetched package an owner runs, if any; a package without a copy fails closed. */
function packageOf(owner: string, deps: DepRecord[]): DepRecord | undefined {
  const pkgs = deps.filter((d) => (d.kind === "npm" || d.kind === "pypi") && d.addedFor === undefined);
  for (const d of pkgs) if (d.artifact === undefined) throw new Error(`${owner}: package '${d.spec}' has no prefetched copy`);
  return pkgs[0];
}

function copyPath(d: DepRecord): string {
  const a = d.artifact!;
  return path.join(depsDir(), a.id, ...a.entry.split("/"));
}

/** `skills:s/run.js` → `${STRONGSUIT_ARTIFACT}/skills/s/run.js`. */
function artifactPath(inTree: string): string {
  const colon = inTree.indexOf(":");
  return `${ARTIFACT_VAR}/${inTree.slice(0, colon)}/${inTree.slice(colon + 1)}`;
}

/**
 * The replacement for `word` if it names one of `scripts` (exactly, through
 * `cwd`, or as the value of `--opt=<path>`), marking that script as found.
 */
function scriptWord(word: string, cwd: string | undefined, scripts: DepRecord[], found: Set<DepRecord>): string | undefined {
  const names = (w: string, s: DepRecord): boolean =>
    w === s.spec || (cwd !== undefined && !isAbsolutePath(w) && path.resolve(cwd, w) === s.spec);
  for (const s of scripts) {
    if (names(word, s)) {
      found.add(s);
      return artifactPath(s.inTree!);
    }
    const eq = word.indexOf("=");
    if (word.startsWith("-") && eq > 0 && names(word.slice(eq + 1), s)) {
      found.add(s);
      return `${word.slice(0, eq + 1)}${artifactPath(s.inTree!)}`;
    }
  }
  return undefined;
}

function checkAllFound(owner: string, scripts: DepRecord[], found: Set<DepRecord>): void {
  const missing = scripts.find((s) => !found.has(s));
  if (missing !== undefined) throw new Error(`${owner}: can't find the script '${missing.spec}' in its command to run it from the artifact`);
}

/** An MCP stdio server: program and arguments. */
function launchArgv(owner: string, command: string, args: string[], cwd: string | undefined, deps: DepRecord[]): { command: string; args: string[] } {
  let cmd = command;
  let rest = args;
  const pkg = packageOf(owner, deps);
  if (pkg !== undefined) {
    // The package-runner words, up to the program they name, are removed.
    const token = pkg.bin ?? pkg.spec;
    const at = args.indexOf(token);
    if (at < 0) throw new Error(`${owner}: can't find '${token}' in its command to run the prefetched copy`);
    cmd = copyPath(pkg);
    rest = args.slice(at + 1);
  }
  const scripts = deps.filter((d) => d.kind === "script" && d.inTree !== undefined);
  const found = new Set<DepRecord>();
  const swap = (w: string): string => scriptWord(w, cwd, scripts, found) ?? w;
  const out = { command: swap(cmd), args: rest.map(swap) };
  checkAllFound(owner, scripts, found);
  return out;
}

interface Span {
  text: string;
  start: number;
  end: number;
}

/**
 * The words of a simple shell command with their source spans. Only the
 * syntax `detectHookDeps` accepts reaches here (an active hook); anything
 * else throws.
 */
function shellSpans(s: string): Span[] {
  const out: Span[] = [];
  let text = "";
  let start = -1;
  const end = (i: number): void => {
    if (start >= 0) out.push({ text, start, end: i });
    text = "";
    start = -1;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === " " || c === "\t") {
      end(i);
      continue;
    }
    if (start < 0) start = i;
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      if (close < 0) throw new Error("unterminated quote");
      text += s.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === "\\" && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1])) j++;
        text += s[j];
      }
      if (j >= s.length) throw new Error("unterminated quote");
      i = j;
    } else if (c === "\\") {
      if (i + 1 >= s.length) throw new Error("trailing backslash");
      text += s[++i];
    } else {
      text += c;
    }
  }
  end(s.length);
  return out;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A hook: its shell command line, with the rewritten words replaced and quoted; other words keep their source text. */
function launchShell(owner: string, line: string, deps: DepRecord[]): string {
  const pkg = packageOf(owner, deps);
  const scripts = deps.filter((d) => d.kind === "script" && d.inTree !== undefined);
  if (pkg === undefined && scripts.length === 0) return line;
  let words: Span[];
  try {
    words = shellSpans(line);
  } catch (err) {
    throw new Error(`${owner}: can't rewrite the hook command (${(err as Error).message})`);
  }
  const edits: { start: number; end: number; text: string }[] = [];
  let from = 0;
  if (pkg !== undefined) {
    const token = pkg.bin ?? pkg.spec;
    const at = words.findIndex((w, i) => i > 0 && w.text === token);
    if (at < 0) throw new Error(`${owner}: can't find '${token}' in its command to run the prefetched copy`);
    edits.push({ start: words[0].start, end: words[at].end, text: shellQuote(copyPath(pkg)) });
    from = at + 1;
  }
  const found = new Set<DepRecord>();
  for (const w of words.slice(from)) {
    const swapped = scriptWord(w.text, undefined, scripts, found);
    if (swapped !== undefined) edits.push({ start: w.start, end: w.end, text: shellQuote(swapped) });
  }
  checkAllFound(owner, scripts, found);
  let out = line;
  for (const e of edits.reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/** One entry per active stdio MCP server and hook; owners in `off` are left out (C21). */
function launchOf(suit: BuiltSuit, off: Set<string>): CompileInput["launch"] {
  const m = suit.resolved.manifest;
  const depsOf = (owner: string): DepRecord[] => {
    const o = owner.toLowerCase();
    return suit.deps.filter((d) => d.owner.toLowerCase() === o);
  };
  const launch: CompileInput["launch"] = Object.create(null);
  for (const name of Object.keys(m.mcp)) {
    const key = `mcp:${name}`;
    const s = m.mcp[name];
    if (s.transport !== "stdio" || off.has(key)) continue;
    launch[key] = launchArgv(key, s.command, s.args, s.cwd, depsOf(key));
  }
  m.hooks.forEach((h, i) => {
    const key = `hook:${suit.resolved.hookOrigins[i].id}`;
    if (off.has(key)) return;
    launch[key] = { command: launchShell(key, h.command, depsOf(key)), args: [] };
  });
  return launch;
}

/**
 * Computes `launch`, leaving out every owner in `fields.skipped` or
 * `suit.inactive`, then the hash of all fields except the suit's tree roots.
 * An absent `model` is left out, never hashed as undefined (C16).
 */
export function makeCompileInput(fields: Omit<CompileInput, "hash" | "launch">): CompileInput {
  const off = new Set([...fields.skipped.map((s) => s.key), ...fields.suit.inactive.map((i) => i.key)]);
  const launch = launchOf(fields.suit, off);
  const { model, ...rest } = fields;
  const input: Omit<CompileInput, "hash"> = model === undefined ? { ...rest, launch } : { ...rest, model, launch };

  const { trees, ...suitRest } = fields.suit;
  const rootless: Record<string, { kind: FileKind; name: string; hash: string; layer: string }> = Object.create(null);
  for (const key of Object.keys(trees)) {
    const { root: _root, ...t } = trees[key];
    rootless[key] = t;
  }
  return { ...input, hash: digestOf({ ...input, suit: { ...suitRest, trees: rootless } }) };
}
