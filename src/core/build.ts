/**
 * The built suit and the compile input (plan Task 20).
 *
 * `buildSuit` joins a resolved suit with its layers' reviewed snapshots:
 * every tree comes from the snapshot of the layer it resolved to, never from
 * the live library. `makeCompileInput` adds what one launch needs (harness
 * and its binary, entry point, model, what the assessment skipped, the
 * ambient inventory, the probe's capability table) plus `launch`, the
 * command each active consumer runs, and hashes it all as the compile cache
 * key. The caller's arguments are not part of it: they reach the harness
 * only through `Adapter.invocation`, so a new prompt reuses the artifact.
 *
 * Launch (decision Q1, D5): a prefetched package runs from its copy in the
 * dependency store, a program, path or working directory inside a suit tree
 * is taken from the artifact, an installed program runs from the path it was
 * approved by (Q2), and everything else is unchanged. Adapters launch from
 * `launch` only, never from the manifest's `command` or `cwd`.
 */

import path from "node:path";
import type { AmbientInventory, CapabilityTable, EntryPoint, ValidationResult } from "./adapter.js";
import type { DepRecord } from "./deps/detect.js";
import { digestOf } from "./hash.js";
import { depsDir, strongsuitHome } from "./home.js";
import type { ResolvedSuit } from "./layers.js";
import {
  foldedKey,
  isPathValue,
  packageOf,
  pathInWord,
  pathValues,
  placeProblem,
  placeValue,
  refuseReservedIn,
  runnerWords,
  shellSpans,
  backslashProblem,
  type LaunchTarget,
  type Place,
  type Span,
} from "./launch-rules.js";
import type { FileKind, Harness, ManifestV2 } from "./manifest/types.js";
import { layerOfNativeId, nativeHookElements, readNativeHooks, type NativeHookCommand } from "./native-hooks.js";
import { escapeText } from "./review/plan.js";
import type { Snapshot } from "./snapshot-types.js";

/**
 * Stands for the compiled artifact dir in `launch`; `bindArtifact` (Task 22)
 * replaces it. Every `${STRONGSUIT_…}` name is reserved: staging holds an
 * owner that writes one in a command, argument, cwd, env value, URL or header
 * inactive (launch-rules.ts), and `buildSuit` refuses such a manifest as a
 * backstop, so the only occurrences in `launch` are the ones this module put
 * there. In a hook line it only ever appears inside single quotes, which is
 * why `bindArtifact` refuses a dir that could leave them.
 */
export const ARTIFACT_VAR = "${STRONGSUIT_ARTIFACT}";

export interface BuiltSuit {
  resolved: ResolvedSuit;
  /** `<kind>:<name>` → the reviewed tree, from the snapshot of `layer`. */
  trees: Record<string, { kind: FileKind; name: string; root: string; hash: string; layer: string }>;
  deps: DepRecord[];
  inactive: { key: string; reason: string }[];
  /** `digestOf({ manifest, trees: key → hash, deps, hookOrigins, xHookIds })`. */
  hash: string;
  clashes: string[];
}

/**
 * What one consumer runs. An MCP server is a program, its arguments and, if
 * set, its working directory and environment. A hook is a shell command line
 * in `command`, with `args` empty and no `cwd` or `env`. Adapters never read
 * the manifest's `command`, `args`, `cwd` or `env` for a stdio server.
 */
export interface LaunchEntry {
  command: string;
  args: string[];
  cwd?: string;
  /** A stdio server's env (present when it sets any), path values inside a suit tree taken from the artifact. */
  env?: Record<string, string>;
}

export interface CompileInput {
  suit: BuiltSuit;
  harness: Harness;
  /** The harness program the probe ran; `Adapter.invocation` launches it. */
  harnessBinary: string;
  harnessVersion: string;
  adapterVersion: string;
  entryPoint: EntryPoint;
  model?: string;
  skipped: { key: string; reason: string }[];
  ambient: AmbientInventory;
  /** The probe's table for `entryPoint`: compile and validate see exactly what assessment saw. */
  caps: CapabilityTable;
  /** The validator the probe reported (`ProbeResult.validator`): `validate` uses this one. */
  validator: ValidationResult["kind"];
  /** Owner → what to run; may contain `${STRONGSUIT_ARTIFACT}`. */
  launch: Record<string, LaunchEntry>;
  /**
   * The strongsuit home the D3 guard keeps the agent from editing
   * (`strongsuitHome()`), or "" on Windows, where the guard is left out. In
   * the input (and its hash) so compile reads nothing else (ruling R35).
   */
  guardHome: string;
  /** Every field except the suit's tree roots; a probe change rebuilds. */
  hash: string;
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];

function has(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function treeIn(snap: Snapshot, key: string): Snapshot["trees"][string] | undefined {
  const k = foldedKey(Object.keys(snap.trees), key);
  return k === undefined ? undefined : snap.trees[k];
}

/**
 * Places an MCP server's cwd by where it really is (launch-rules.ts). Throws
 * when it is relative, has `..`, or can't be resolved.
 */
function cwdPlace(owner: string, cwd: string): Place {
  return placeValue(`${owner}: cwd '${cwd}'`, cwd);
}

/** Throws when a manifest string uses a reserved `${STRONGSUIT_…}` name (staging holds such owners inactive). */
function refuseReserved(m: ManifestV2): void {
  for (const name of Object.keys(m.mcp)) refuseReservedIn(`mcp:${name}`, { server: m.mcp[name] });
  m.hooks.forEach((h, i) => refuseReservedIn(`hooks[${i}]`, { hook: h.command }));
}

/**
 * Builds the suit `resolved` describes from the reviewed `snapshots` (layer
 * name → snapshot). Each tree comes from its origin layer; an earlier layer
 * with a different tree for the same key is a clash (`strict` throws).
 * `deps` keeps the records of the merged suit's owners, each from its own
 * layer; `inactive` is the layers' inactive owners that the merged suit
 * doesn't have active. Throws when a snapshot is missing, a listed component
 * has no tree, the manifest uses a reserved `${STRONGSUIT_…}` name, or a
 * required hook uses a path from a tree other than the one it was reviewed
 * with. An MCP server or optional hook that does (a path or a cwd) is turned
 * off instead: listed in `inactive` and as a clash (`strict` throws).
 */
export function buildSuit(resolved: ResolvedSuit, snapshots: Record<string, Snapshot>, opts: { strict?: boolean } = {}): BuiltSuit {
  const snap = (layer: string): Snapshot => {
    if (!has(snapshots, layer)) throw new Error(`layer '${layer}': no reviewed snapshot`);
    return snapshots[layer];
  };
  let m = resolved.manifest;
  refuseReserved(m);
  nativeBlockers(resolved, snapshots);
  for (const c of nativeCommands(resolved)) refuseReservedIn(c.owner, { hook: c.command });

  // Trees, from each key's origin layer.
  const trees: BuiltSuit["trees"] = Object.create(null);
  const clashes: string[] = [];
  for (const kind of FILE_KINDS) {
    for (const name of m[kind]) {
      const key = `${kind}:${name}`;
      const layer = resolved.origins[key];
      if (layer === undefined) throw new Error(`${key}: no origin layer`);
      const t = treeIn(snap(layer), key);
      if (t === undefined) throw new Error(`${key}: the snapshot of ${layer} has no tree for it`);
      trees[key] = { kind, name, root: t.root, hash: t.hash, layer };
      for (const earlier of resolved.alsoIn[key] ?? []) {
        const other = treeIn(snap(earlier), key);
        if (other === undefined || other.hash === t.hash) continue;
        const clash = `${key} differs between ${earlier} and ${layer}; using ${layer}`;
        if (opts.strict === true) throw new Error(clash);
        if (!clashes.includes(clash)) clashes.push(clash);
      }
    }
  }

  // The owners the merged suit has, and the layer each comes from. Server
  // names fold case across layers.
  const mcpShown: Record<string, string> = Object.create(null);
  for (const n of Object.keys(m.mcp)) mcpShown[n.toLowerCase()] = n;
  const ownerLayer = (owner: string): string | undefined => {
    if (owner.startsWith("mcp:")) {
      const shown = mcpShown[owner.slice("mcp:".length).toLowerCase()];
      return shown === undefined ? undefined : resolved.origins[`mcp:${shown}`];
    }
    if (owner.startsWith("xhook:")) {
      // `xhook:<harness>:<layer>.<n>:<k>`: the id names its layer.
      const [, harness = "", id = ""] = owner.split(":");
      const ids = Object.hasOwn(resolved.xHookIds, harness) ? resolved.xHookIds[harness as Harness] : undefined;
      return ids?.includes(id) === true ? layerOfNativeId(id) : undefined;
    }
    const at = resolved.hookOrigins.findIndex((h) => `hook:${h.id}` === owner);
    return at === -1 ? undefined : resolved.hookOrigins[at].layer;
  };

  // Each owner's records come from its own layer only.
  const deps: DepRecord[] = [];
  const seen = new Set<string>();
  for (const layer of resolved.layers) {
    for (const d of snap(layer).body.deps) {
      if (ownerLayer(d.owner) !== layer || seen.has(d.key)) continue;
      seen.add(d.key);
      deps.push(d);
    }
  }

  // A program, path or cwd inside a suit tree is covered by that tree's hash:
  // the tree the suit uses must be the one reviewed with the consumer.
  const sameTree = (owner: string, treeKey: string, what: string): void => {
    const from = ownerLayer(owner)!;
    const used = foldedKey(Object.keys(trees), treeKey);
    if (used === undefined) throw new Error(`${owner} ${what}, which the suit doesn't have`);
    const reviewed = treeIn(snap(from), treeKey);
    if (reviewed === undefined || trees[used].hash !== reviewed.hash) {
      throw new Error(`${owner} ${what}, reviewed with ${from}'s tree, but the suit uses ${trees[used].layer}'s`);
    }
  };
  // Every path value launch takes from the artifact (ruling #5b), and a cwd.
  const pathsInTrees = (owner: string, target: LaunchTarget): void => {
    let values;
    try {
      values = pathValues(target);
    } catch {
      return; // An unparseable hook line: makeCompileInput refuses it.
    }
    for (const v of values) {
      const place = placeValue(`${owner}: ${v.what} '${v.value}'`, v.value);
      if ("tree" in place) sameTree(owner, place.tree, `uses ${v.what} in ${place.tree}`);
    }
  };
  // An optional owner that fails this is turned off, not the suit (the
  // parked M1 finding): a layer clash, so --strict refuses. A required hook
  // still refuses the suit (principle 7).
  const turnedOff = new Map<string, string>();
  const checkOwner = (owner: string, required: boolean, check: () => void): void => {
    try {
      check();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (required || !msg.startsWith(`${owner} `)) throw err;
      const clash = `${escapeText(msg)}; turned off`;
      if (opts.strict === true) throw new Error(clash);
      if (!clashes.includes(clash)) clashes.push(clash);
      turnedOff.set(owner, msg.slice(owner.length + 1));
    }
  };
  for (const name of Object.keys(m.mcp)) {
    const s = m.mcp[name];
    if (s.transport !== "stdio") continue;
    checkOwner(`mcp:${name}`, false, () => {
      if (s.cwd !== undefined) {
        const place = cwdPlace(`mcp:${name}`, s.cwd);
        if ("tree" in place) sameTree(`mcp:${name}`, place.tree, `has its cwd in ${place.tree}`);
      }
      pathsInTrees(`mcp:${name}`, { server: s });
    });
  }
  m.hooks.forEach((h, i) => {
    const owner = `hook:${resolved.hookOrigins[i].id}`;
    checkOwner(owner, !h.optional, () => pathsInTrees(owner, { hook: h.command }));
  });
  // Native hooks are restrictions: one that uses another layer's tree refuses the suit.
  for (const c of nativeCommands(resolved)) checkOwner(c.owner, true, () => pathsInTrees(c.owner, { hook: c.command }));
  if (turnedOff.size > 0) {
    const mcp: typeof m.mcp = Object.create(null);
    for (const n of Object.keys(m.mcp)) if (!turnedOff.has(`mcp:${n}`)) mcp[n] = m.mcp[n];
    const keepHook = resolved.hookOrigins.map((h) => !turnedOff.has(`hook:${h.id}`));
    resolved = {
      ...resolved,
      manifest: { ...m, mcp, hooks: m.hooks.filter((_, i) => keepHook[i]) },
      hookOrigins: resolved.hookOrigins.filter((_, i) => keepHook[i]),
    };
    m = resolved.manifest;
    for (let i = deps.length - 1; i >= 0; i--) if (turnedOff.has(deps[i].owner)) deps.splice(i, 1);
  }

  const active = new Set(
    [...Object.keys(trees), ...Object.keys(m.mcp).map((n) => `mcp:${n}`), ...resolved.hookOrigins.map((h) => `hook:${h.id}`)].map((k) =>
      k.toLowerCase(),
    ),
  );
  const inactiveByKey = new Map<string, { key: string; reason: string }>();
  const originOf: Record<string, string> = Object.create(null);
  for (const k of Object.keys(resolved.origins)) originOf[k.toLowerCase()] = resolved.origins[k];
  for (const layer of resolved.layers) {
    for (const i of snap(layer).body.inactive) {
      if (active.has(i.key.toLowerCase())) {
        // L280: this layer's own entry is off, so an earlier layer's one runs instead: say so.
        const from = originOf[i.key.toLowerCase()];
        if (from !== undefined && from !== layer && resolved.layers.indexOf(from) < resolved.layers.indexOf(layer)) {
          const clash = `${i.key} is inactive in ${layer} (${i.reason}); using ${from}'s`;
          if (opts.strict === true) throw new Error(clash);
          if (!clashes.includes(clash)) clashes.push(clash);
        }
        continue;
      }
      inactiveByKey.set(i.key, { key: i.key, reason: i.reason });
    }
  }
  for (const [key, reason] of turnedOff) inactiveByKey.set(key, { key, reason });

  const treeHashes: Record<string, string> = Object.create(null);
  for (const key of Object.keys(trees)) treeHashes[key] = trees[key].hash;
  const hash = digestOf({ manifest: m, trees: treeHashes, deps, hookOrigins: resolved.hookOrigins, xHookIds: resolved.xHookIds });
  return { resolved, trees, deps, inactive: [...inactiveByKey.values()], hash, clashes };
}

// ---------------------------------------------------------------- launch

function copyPath(d: DepRecord): string {
  const a = d.artifact!;
  return path.join(depsDir(), a.id, ...a.entry.split("/"));
}

/**
 * An installed program runs from the path it was found at (`launchPath`),
 * not its realpath: a venv link, a multicall binary or a shim depends on it.
 * `resolvedPath`, the approval key (Q2), is the fallback.
 */
function hostPath(word: string, deps: DepRecord[]): string | undefined {
  const d = deps.find((r) => r.kind === "host" && r.addedFor === undefined && r.spec === word);
  return d?.launchPath ?? d?.resolvedPath;
}

type Trees = BuiltSuit["trees"];

/** `${STRONGSUIT_ARTIFACT}/<kind>/<name>/<sub>`, with the merged tree's spelling of the name. */
function inArtifact(owner: string, trees: Trees, treeKey: string, sub: string[]): string {
  const k = foldedKey(Object.keys(trees), treeKey);
  if (k === undefined) throw new Error(`${owner}: uses ${treeKey}, which the suit doesn't have`);
  return [ARTIFACT_VAR, trees[k].kind, trees[k].name, ...sub].join("/");
}

/** The launch cwd: a suit tree's is taken from the artifact; the rest of the library and the strongsuit home refuse. */
function launchCwd(owner: string, trees: Trees, cwd: string): string {
  const place = cwdPlace(owner, cwd);
  if ("tree" in place) return inArtifact(owner, trees, place.tree, place.sub);
  if ("outside" in place) return place.outside;
  throw new Error(`${owner}: ${placeProblem(`cwd '${cwd}'`, place, Object.keys(trees))}`);
}

/**
 * Ruling #5b: a path value (absolute or `~/`, alone or after `--opt=`) inside
 * a suit tree is taken from the artifact; one outside strongsuit's home is
 * left unchanged (undefined); anywhere else under the home refuses. This is
 * also how a program inside a suit tree runs its reviewed copy (D5): no
 * record claims it, so its word is mapped like any other.
 */
function pathWord(owner: string, trees: Trees, word: string, envValue = false): string | undefined {
  const p = envValue ? (isPathValue(word) ? { prefix: "", value: word } : undefined) : pathInWord(word);
  if (p === undefined) return undefined;
  const what = `'${p.value}'`;
  const place = placeValue(`${owner}: ${what}`, p.value);
  if ("outside" in place) return undefined;
  if ("tree" in place) return `${p.prefix}${inArtifact(owner, trees, place.tree, place.sub)}`;
  throw new Error(`${owner}: ${placeProblem(what, place, Object.keys(trees))}`);
}

/** An MCP stdio server: program, arguments, cwd and env. Word 0 is fixed only when a package or host record claims it. */
function launchArgv(owner: string, trees: Trees, server: { command: string; args: string[]; cwd?: string; env: Record<string, string> }, deps: DepRecord[]): LaunchEntry {
  let words = [server.command, ...server.args];
  const pkg = packageOf(owner, deps);
  let fixed = 0;
  if (pkg !== undefined) {
    words = [copyPath(pkg), ...words.slice(runnerWords(owner, words, pkg))];
    fixed = 1;
  } else {
    const host = hostPath(server.command, deps);
    if (host !== undefined) {
      words[0] = host;
      fixed = 1;
    }
  }
  const out = words.map((w, i) => (i < fixed ? w : (pathWord(owner, trees, w) ?? w)));
  const entry: LaunchEntry = { command: out[0], args: out.slice(1) };
  if (server.cwd !== undefined) entry.cwd = launchCwd(owner, trees, server.cwd);
  const names = Object.keys(server.env);
  if (names.length > 0) {
    const env: Record<string, string> = Object.create(null);
    for (const k of names) env[k] = pathWord(owner, trees, server.env[k], true) ?? server.env[k];
    entry.env = env;
  }
  return entry;
}

/** A word the shell reads back unchanged: bare when it is plain, otherwise single-quoted. */
function shellWord(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A hook: its shell command line, with the rewritten words replaced and quoted; other words keep their source text. */
function launchShell(owner: string, trees: Trees, line: string, deps: DepRecord[]): string {
  const pkg = packageOf(owner, deps);
  // Always parsed: detect records the unquoted first word, so `"jq" .` is host `jq`.
  let words: Span[];
  try {
    words = shellSpans(line);
  } catch (err) {
    throw new Error(`${owner}: can't rewrite the hook command (${(err as Error).message})`);
  }
  if (words.length === 0) throw new Error(`${owner}: can't rewrite an empty hook command`);
  // A snapshot reviewed before this rule may hold such a line.
  const backslashes = backslashProblem({ hook: line });
  if (backslashes !== undefined) throw new Error(`${owner}: ${backslashes}`);
  const edits: { start: number; end: number; text: string }[] = [];
  let from = 0;
  if (pkg !== undefined) {
    from = runnerWords(owner, words.map((w) => w.text), pkg);
    edits.push({ start: words[0].start, end: words[from - 1].end, text: shellWord(copyPath(pkg)) });
  } else {
    const host = hostPath(words[0].text, deps);
    if (host !== undefined) {
      edits.push({ start: words[0].start, end: words[0].end, text: shellWord(host) });
      from = 1;
    }
  }
  for (const w of words.slice(from)) {
    const swapped = pathWord(owner, trees, w.text);
    if (swapped !== undefined) edits.push({ start: w.start, end: w.end, text: shellWord(swapped) });
  }
  if (edits.length === 0) return line;
  let out = line;
  for (const e of edits.reverse()) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/**
 * Native hooks are restrictions (C10), so they fail closed here too, not only
 * at stage: a layer whose snapshot has native hooks but no stored ids (it
 * predates hook ids, so its commands never had dependency review), and any
 * native hook the merged suit can't honour (`readNativeHooks` refused), throw
 * `NativeHookBlockedError`.
 */
function nativeBlockers(resolved: ResolvedSuit, snapshots: Record<string, Snapshot>): void {
  const lines: string[] = [];
  for (const layer of resolved.layers) {
    if (!has(snapshots, layer)) continue;
    const body = snapshots[layer].body;
    for (const h of Object.keys(body.manifest.x) as Harness[]) {
      const block = body.manifest.x[h];
      if (block === undefined || nativeHookElements(block.hooks).length === 0) continue;
      if (body.xHookIds?.[h] === undefined) {
        lines.push(`review suit '${escapeText(layer)}' again: its native hooks predate hook ids`);
        break;
      }
    }
  }
  if (lines.length === 0) {
    for (const h of Object.keys(resolved.xHookIds) as Harness[]) {
      const block = resolved.manifest.x[h];
      if (block === undefined) continue;
      for (const r of readNativeHooks(h, block.hooks, resolved.xHookIds[h]!).refused) lines.push(`${escapeText(r.item)}: ${escapeText(r.reason)}`);
    }
  }
  if (lines.length > 0) throw new NativeHookBlockedError(lines);
}

/** A native hook the launch can't honour; `lines` are escaped, ready to print. */
export class NativeHookBlockedError extends Error {
  constructor(public lines: string[]) {
    super(lines.join("\n"));
    this.name = "NativeHookBlockedError";
  }
}

/** Every runnable command of the merged suit's native hooks (only Claude's block has any). */
export function nativeCommands(resolved: ResolvedSuit): NativeHookCommand[] {
  const out: NativeHookCommand[] = [];
  for (const h of Object.keys(resolved.xHookIds) as Harness[]) {
    const block = resolved.manifest.x[h];
    if (block === undefined) continue;
    out.push(...readNativeHooks(h, block.hooks, resolved.xHookIds[h]!).commands);
  }
  return out;
}

/** One entry per active stdio MCP server, hook and native command; owners in `off` are left out (C21). */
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
    launch[key] = launchArgv(key, suit.trees, s, depsOf(key));
  }
  m.hooks.forEach((h, i) => {
    const key = `hook:${suit.resolved.hookOrigins[i].id}`;
    if (off.has(key)) return;
    launch[key] = { command: launchShell(key, suit.trees, h.command, depsOf(key)), args: [] };
  });
  // Native commands (`xhook:claude:<layer>.<n>:<k>`), rewritten as portable hooks are.
  for (const c of nativeCommands(suit.resolved)) {
    if (off.has(c.owner) || off.has(c.item)) continue;
    launch[c.owner] = { command: launchShell(c.owner, suit.trees, c.command, depsOf(c.owner)), args: [] };
  }
  return launch;
}

/** The D3 guard's home: `strongsuitHome()`, or "" on Windows (no guard there). */
export function defaultGuardHome(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "" : strongsuitHome();
}

/**
 * Computes `launch`, leaving out every owner in `fields.skipped` or
 * `suit.inactive`, and `guardHome` unless given (`defaultGuardHome()`), then
 * the hash of all fields except the suit's tree roots. An absent `model` is
 * left out, never hashed as undefined (C16).
 */
export function makeCompileInput(fields: Omit<CompileInput, "hash" | "launch" | "guardHome"> & { guardHome?: string }): CompileInput {
  const off = new Set([...fields.skipped.map((s) => s.key), ...fields.suit.inactive.map((i) => i.key)]);
  const launch = launchOf(fields.suit, off);
  const { model, guardHome = defaultGuardHome(), ...rest } = fields;
  const input: Omit<CompileInput, "hash"> = model === undefined ? { ...rest, guardHome, launch } : { ...rest, model, guardHome, launch };
  return { ...input, hash: compileInputHash(input) };
}

/** The cache key of `input`: every field except the suit's tree roots (compile recomputes it). */
export function compileInputHash(input: Omit<CompileInput, "hash">): string {
  const { trees, ...suitRest } = input.suit;
  const rootless: Record<string, { kind: FileKind; name: string; hash: string; layer: string }> = Object.create(null);
  for (const key of Object.keys(trees)) {
    const { root: _root, ...t } = trees[key];
    rootless[key] = t;
  }
  return digestOf({ ...input, suit: { ...suitRest, trees: rootless } });
}

/** Characters that could leave a single-quoted shell word, or end a line or string, on every platform. */
const UNSAFE_DIR = /['"\n\r\0]/;

/**
 * Binds `${STRONGSUIT_ARTIFACT}` in every launch entry to `dir`. Refuses a
 * dir containing `'`, `"`, a newline, a carriage return or NUL on every
 * platform: in a hook line the variable sits inside single quotes, which
 * such a dir could close. On POSIX a backslash is refused too; on win32 the
 * dir's separators are written as `/` (which Windows accepts), so no
 * backslash ever reaches a launch entry. `platform` is injectable for tests.
 */
export function bindArtifact(launch: CompileInput["launch"], artifactDir: string, platform: NodeJS.Platform = process.platform): CompileInput["launch"] {
  if (UNSAFE_DIR.test(artifactDir) || (platform !== "win32" && artifactDir.includes("\\"))) {
    throw new Error("artifact dir contains a quote, a backslash, a newline or NUL; refusing to bind it into launch commands");
  }
  const dir = platform === "win32" ? artifactDir.replace(/\\/g, "/") : artifactDir;
  const bind = (s: string): string => s.split(ARTIFACT_VAR).join(dir);
  const out: CompileInput["launch"] = Object.create(null);
  for (const key of Object.keys(launch)) {
    const e = launch[key];
    const bound: LaunchEntry = { command: bind(e.command), args: e.args.map(bind) };
    if (e.cwd !== undefined) bound.cwd = bind(e.cwd);
    if (e.env !== undefined) {
      const env: Record<string, string> = Object.create(null);
      for (const k of Object.keys(e.env)) env[k] = bind(e.env[k]);
      bound.env = env;
    }
    out[key] = bound;
  }
  return out;
}
