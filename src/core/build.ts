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
 * dependency store, a script or working directory inside a suit tree is
 * taken from the artifact, an installed program runs from the path it was
 * approved by (Q2), and everything else is unchanged. Adapters launch from
 * `launch` only, never from the manifest's `command` or `cwd`.
 */

import path from "node:path";
import type { AmbientInventory, EntryPoint } from "./adapter.js";
import type { DepRecord } from "./deps/detect.js";
import { digestOf } from "./hash.js";
import { defaultStrongsuitHome, depsDir, libraryDir, strongsuitHome } from "./home.js";
import { ownedForms, placePath, placeUnder } from "./owned-path.js";
import type { ResolvedSuit } from "./layers.js";
import type { FileKind, Harness, ManifestV2 } from "./manifest/types.js";
import type { Snapshot } from "./snapshot-types.js";

/**
 * Stands for the compiled artifact dir in `launch`; `bindArtifact` (Task 22)
 * replaces it. Every `${STRONGSUIT_…}` name is reserved: `buildSuit` refuses a
 * manifest that writes one in a command, argument, cwd, env value, URL or
 * header, so the only occurrences in `launch` are the ones this module put
 * there. In a hook line it only ever appears inside single quotes, which is
 * why `bindArtifact` refuses a dir that could leave them.
 */
export const ARTIFACT_VAR = "${STRONGSUIT_ARTIFACT}";
const RESERVED = "${STRONGSUIT_";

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

/**
 * What one consumer runs. An MCP server is a program, its arguments and, if
 * set, its working directory. A hook is a shell command line in `command`,
 * with `args` empty and no `cwd`. Adapters never read the manifest's `cwd`.
 */
export interface LaunchEntry {
  command: string;
  args: string[];
  cwd?: string;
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
  /** Owner → what to run; may contain `${STRONGSUIT_ARTIFACT}`. */
  launch: Record<string, LaunchEntry>;
  /** Every field except the suit's tree roots, `launchArgs` in order. */
  hash: string;
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];

function has(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** The key in `keys` equal to `key` ignoring case (layers fold name case). */
function foldedKey(keys: string[], key: string): string | undefined {
  if (keys.includes(key)) return key;
  const folded = key.toLowerCase();
  return keys.find((k) => k.toLowerCase() === folded);
}

function treeIn(snap: Snapshot, key: string): Snapshot["trees"][string] | undefined {
  const k = foldedKey(Object.keys(snap.trees), key);
  return k === undefined ? undefined : snap.trees[k];
}

/** Where an MCP cwd points: inside a suit-tree-shaped library path, elsewhere in the library or the home, or outside. */
type CwdPlace = { tree: string; sub: string[] } | { owned: "library" | "home" } | { outside: string };

/**
 * Places an MCP server's cwd by where it really is (owned-path.ts: `~/`
 * expanded, `..` refused, links and case resolved). Throws when it is
 * relative, has `..`, or can't be resolved.
 */
function cwdPlace(owner: string, cwd: string): CwdPlace {
  const placed = placePath(cwd, `${owner}: cwd '${cwd}'`);
  const lib = placeUnder(ownedForms([libraryDir()]), placed);
  if (lib !== undefined) {
    const [kind, name, ...sub] = lib.segments;
    const k = FILE_KINDS.find((f) => kind !== undefined && f === kind.toLowerCase());
    return k !== undefined && name !== undefined ? { tree: `${k}:${name}`, sub } : { owned: "library" };
  }
  if (placeUnder(ownedForms([strongsuitHome(), defaultStrongsuitHome()]), placed) !== undefined) return { owned: "home" };
  return { outside: placed.abs };
}

/** Throws when a manifest string uses a reserved `${STRONGSUIT_…}` name. */
function refuseReserved(m: ManifestV2): void {
  const check = (where: string, value: string): void => {
    if (value.includes(RESERVED)) throw new Error(`${where} uses the reserved name ${RESERVED}…}; rename it`);
  };
  for (const name of Object.keys(m.mcp)) {
    const s = m.mcp[name];
    const at = `mcp:${name}`;
    if (s.transport === "stdio") {
      check(`${at} command`, s.command);
      s.args.forEach((a, i) => check(`${at} args[${i}]`, a));
      if (s.cwd !== undefined) check(`${at} cwd`, s.cwd);
      for (const k of Object.keys(s.env)) check(`${at} env ${k}`, s.env[k]);
    } else {
      check(`${at} url`, s.url);
      for (const k of Object.keys(s.headers)) check(`${at} header ${k}`, s.headers[k]);
    }
  }
  m.hooks.forEach((h, i) => check(`hooks[${i}] command`, h.command));
}

/**
 * Builds the suit `resolved` describes from the reviewed `snapshots` (layer
 * name → snapshot). Each tree comes from its origin layer; an earlier layer
 * with a different tree for the same key is a clash (`strict` throws).
 * `deps` keeps the records of the merged suit's owners, each from its own
 * layer; `inactive` is the layers' inactive owners that the merged suit
 * doesn't have active. Throws when a snapshot is missing, a listed component
 * has no tree, the manifest uses a reserved `${STRONGSUIT_…}` name, or a
 * consumer runs a script or uses a cwd from a tree other than the one it was
 * reviewed with.
 */
export function buildSuit(resolved: ResolvedSuit, snapshots: Record<string, Snapshot>, opts: { strict?: boolean } = {}): BuiltSuit {
  const snap = (layer: string): Snapshot => {
    if (!has(snapshots, layer)) throw new Error(`layer '${layer}': no reviewed snapshot`);
    return snapshots[layer];
  };
  const m = resolved.manifest;
  refuseReserved(m);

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

  // A script or cwd inside a suit tree is covered by that tree's hash: the
  // tree the suit uses must be the one reviewed with the consumer.
  const sameTree = (owner: string, treeKey: string, what: string): void => {
    const from = ownerLayer(owner)!;
    const used = foldedKey(Object.keys(trees), treeKey);
    if (used === undefined) throw new Error(`${owner} ${what}, which the suit doesn't have`);
    const reviewed = treeIn(snap(from), treeKey);
    if (reviewed === undefined || trees[used].hash !== reviewed.hash) {
      throw new Error(`${owner} ${what}, reviewed with ${from}'s tree, but the suit uses ${trees[used].layer}'s`);
    }
  };
  for (const d of deps) {
    if (d.kind === "script" && d.inTree !== undefined) sameTree(d.owner, d.inTree.slice(0, d.inTree.indexOf("/")), `runs ${d.inTree}`);
  }
  for (const name of Object.keys(m.mcp)) {
    const s = m.mcp[name];
    if (s.transport !== "stdio" || s.cwd === undefined) continue;
    const place = cwdPlace(`mcp:${name}`, s.cwd);
    if ("tree" in place) sameTree(`mcp:${name}`, place.tree, `has its cwd in ${place.tree}`);
  }

  const active = new Set(
    [...Object.keys(trees), ...Object.keys(m.mcp).map((n) => `mcp:${n}`), ...resolved.hookOrigins.map((h) => `hook:${h.id}`)].map((k) =>
      k.toLowerCase(),
    ),
  );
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

/** The program name: basename without a Windows suffix. */
function programName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command;
  return base.replace(/\.(exe|cmd|bat)$/i, "");
}

/**
 * What a package runner does with a `--` right after the program it names
 * (checked against npm 10.9, pnpm 11.25 and uv 0.13): `npm exec`/`npm x`
 * drop it, unless a `--` came before the package; npx, pnpm dlx, uvx and
 * `uv tool run` pass it to the program. bunx, `bun x` and `pipx run` weren't
 * checked, so a `--` there is refused rather than guessed.
 */
function dashDash(words: string[]): "drop" | "keep" | "unknown" {
  const name = programName(words[0] ?? "");
  if (name === "npm" && (words[1] === "exec" || words[1] === "x")) return "drop";
  if (name === "npx" || name === "uvx" || (name === "pnpm" && words[1] === "dlx") || (name === "uv" && words[1] === "tool")) return "keep";
  return "unknown";
}

/**
 * How many leading words (the runner and its own arguments, up to and
 * including the program token) a prefetched package replaces, plus a `--`
 * right after the token where the runner drops it.
 */
function runnerWords(owner: string, words: string[], pkg: DepRecord): number {
  const token = pkg.bin ?? pkg.spec;
  const at = words.indexOf(token, 1);
  if (at < 0) throw new Error(`${owner}: can't find '${token}' in its command to run the prefetched copy`);
  if (words[at + 1] !== "--") return at + 1;
  const rule = dashDash(words);
  if (rule === "unknown") throw new Error(`${owner}: can't tell whether ${programName(words[0])} passes the '--' after '${token}' to the program; remove it`);
  const dashBefore = words.slice(1, at).includes("--");
  return rule === "drop" && !dashBefore ? at + 2 : at + 1;
}

/** The prefetched package an owner runs, if any. A package without a copy, or two npm packages, fail closed. */
function packageOf(owner: string, deps: DepRecord[]): DepRecord | undefined {
  const pkgs = deps.filter((d) => (d.kind === "npm" || d.kind === "pypi") && d.addedFor === undefined);
  for (const d of pkgs) if (d.artifact === undefined) throw new Error(`${owner}: package '${d.spec}' has no prefetched copy`);
  if (pkgs.filter((d) => d.kind === "npm").length > 1) {
    throw new Error(`${owner}: runs more than one npm package (${pkgs.map((d) => d.spec).join(", ")}); can't tell which copy to run`);
  }
  return pkgs[0];
}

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

function scriptTarget(owner: string, trees: Trees, s: DepRecord): string {
  const inTree = s.inTree!;
  const slash = inTree.indexOf("/");
  return inArtifact(owner, trees, inTree.slice(0, slash), inTree.slice(slash + 1).split("/"));
}

/**
 * The replacement for `word` if it names one of `scripts` (exactly, through
 * `cwd`, or as the value of `--opt=<path>`), marking that script as found.
 */
function scriptWord(owner: string, trees: Trees, word: string, cwd: string | undefined, scripts: DepRecord[], found: Set<DepRecord>): string | undefined {
  const names = (w: string, s: DepRecord): boolean =>
    w === s.spec || (cwd !== undefined && !isAbsolutePath(w) && path.resolve(cwd, w) === s.spec);
  for (const s of scripts) {
    if (names(word, s)) {
      found.add(s);
      return scriptTarget(owner, trees, s);
    }
    const eq = word.indexOf("=");
    if (word.startsWith("-") && eq > 0 && names(word.slice(eq + 1), s)) {
      found.add(s);
      return `${word.slice(0, eq + 1)}${scriptTarget(owner, trees, s)}`;
    }
  }
  return undefined;
}

function checkAllFound(owner: string, scripts: DepRecord[], found: Set<DepRecord>): void {
  const missing = scripts.find((s) => !found.has(s));
  if (missing !== undefined) throw new Error(`${owner}: can't find the script '${missing.spec}' in its command to run it from the artifact`);
}

const inTreeScripts = (deps: DepRecord[]): DepRecord[] => deps.filter((d) => d.kind === "script" && d.inTree !== undefined);

/** The launch cwd: a suit tree's is taken from the artifact; the rest of the library and the strongsuit home refuse. */
function launchCwd(owner: string, trees: Trees, cwd: string): string {
  const place = cwdPlace(owner, cwd);
  if ("tree" in place) return inArtifact(owner, trees, place.tree, place.sub);
  if ("outside" in place) return place.outside;
  if (place.owned === "library") throw new Error(`${owner}: cwd '${cwd}' is in the library but outside the suit's trees`);
  throw new Error(`${owner}: cwd '${cwd}' is inside the strongsuit home`);
}

/** An MCP stdio server: program, arguments and cwd. */
function launchArgv(owner: string, trees: Trees, server: { command: string; args: string[]; cwd?: string }, deps: DepRecord[]): LaunchEntry {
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
  const scripts = inTreeScripts(deps);
  const found = new Set<DepRecord>();
  const out = words.map((w, i) => (i < fixed ? w : (scriptWord(owner, trees, w, server.cwd, scripts, found) ?? w)));
  checkAllFound(owner, scripts, found);
  const entry: LaunchEntry = { command: out[0], args: out.slice(1) };
  if (server.cwd !== undefined) entry.cwd = launchCwd(owner, trees, server.cwd);
  return entry;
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

/** A word the shell reads back unchanged: bare when it is plain, otherwise single-quoted. */
function shellWord(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A hook: its shell command line, with the rewritten words replaced and quoted; other words keep their source text. */
function launchShell(owner: string, trees: Trees, line: string, deps: DepRecord[]): string {
  const pkg = packageOf(owner, deps);
  const scripts = inTreeScripts(deps);
  // Always parsed: detect records the unquoted first word, so `"jq" .` is host `jq`.
  let words: Span[];
  try {
    words = shellSpans(line);
  } catch (err) {
    throw new Error(`${owner}: can't rewrite the hook command (${(err as Error).message})`);
  }
  if (words.length === 0) throw new Error(`${owner}: can't rewrite an empty hook command`);
  if (pkg === undefined && scripts.length === 0 && hostPath(words[0].text, deps) === undefined) return line;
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
  const found = new Set<DepRecord>();
  for (const w of words.slice(from)) {
    const swapped = scriptWord(owner, trees, w.text, undefined, scripts, found);
    if (swapped !== undefined) edits.push({ start: w.start, end: w.end, text: shellWord(swapped) });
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
    launch[key] = launchArgv(key, suit.trees, s, depsOf(key));
  }
  m.hooks.forEach((h, i) => {
    const key = `hook:${suit.resolved.hookOrigins[i].id}`;
    if (off.has(key)) return;
    launch[key] = { command: launchShell(key, suit.trees, h.command, depsOf(key)), args: [] };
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
    out[key] = bound;
  }
  return out;
}
