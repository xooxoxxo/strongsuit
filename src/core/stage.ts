/**
 * Confined staging of a suit (plan Task 13).
 *
 * A stage is a private copy of everything a review looks at: the manifest
 * (redacted, with secret-carrying owners removed) and each component's
 * complete tree, copied byte for byte with the hash taken from the bytes
 * that were written. Review, snapshot and build then work from the stage,
 * never from the live library (Review Focus 5).
 *
 * Restrictions fail closed: a literal secret in a remote or unknown suit
 * (in the manifest or in a component file), an x-block file reference, an
 * unsafe tree, or a required hook that breaks the launch rules throws, and
 * the staging dir is removed on every failure path. Missing components,
 * dependencies that aren't pinned, and MCP servers or optional hooks that
 * break the launch rules (launch-rules.ts) only make their owner inactive,
 * with the reason. A component file carrying a token in a local suit makes
 * that component inactive; its bytes are never written to the stage.
 */

import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { detectDeps, detectHookDeps, type DepRecord } from "./deps/detect.js";
import type { DepResolveOptions, IntegrityResolver } from "./deps/resolve.js";
import { sha256Hex } from "./hash.js";
import { defaultStrongsuitCache, defaultStrongsuitHome, libraryDir, stagingDir, strongsuitCache, strongsuitHome } from "./home.js";
import { readComponent } from "./library.js";
import { launchProblem, type LaunchTarget } from "./launch-rules.js";
import { hookOccurrenceIds } from "./manifest/hooks.js";
import { parseManifestV2 } from "./manifest/parse.js";
import { findLiteralSecrets, redact, secretPolicy, TOKEN_PATTERN } from "./manifest/secrets.js";
import { checkName, HARNESSES, ManifestError, type FileKind, type Harness, type ManifestV2 } from "./manifest/types.js";
import { convertV1ToV2 } from "./manifest/v1.js";
import { CLAUDEMD_NEEDS_MIGRATE, nativeHookIds, readNativeHooks } from "./native-hooks.js";
import { expandHome, hasDotDot, NOT_A_PATH_CODES, realPathOf, within } from "./owned-path.js";
import { makeWritableRecursive } from "./publish.js";
import { loadSuitDoc, suitFile, yamlErrorText } from "./suits.js";
import { TreeError, treeHash, type TreeEntry } from "./tree.js";

/** quarantine: `<root>/suit.yaml` plus `<root>/<kind>/<name>`. */
export type StageSource = { kind: "library" } | { kind: "quarantine"; root: string };

export interface StagedTree {
  kind: FileKind;
  name: string;
  /** The staged copy: a directory, or the file itself for the `<name>.md` form. */
  root: string;
  entries: TreeEntry[];
  hash: string;
}

export interface InactiveOwner {
  key: string;
  reason: string;
  /**
   * Hooks only: false when the hook was optional. A hook removed for a
   * literal secret is gone from the staged manifest, so this is the only
   * place Task 19 can see that it was a restriction (C10).
   */
  required?: boolean;
}

export interface Stage {
  /** `<stagingDir>/<random>`, removed by `discardStage`. */
  dir: string;
  suit: string;
  origin: "local" | "remote" | "unknown";
  /** Redacted; owners with literal secrets removed. */
  manifest: ManifestV2;
  /** sha256 hex of the live manifest bytes. */
  sourceManifestHash: string;
  /** `"skills:foo"` → its staged copy. */
  trees: Record<string, StagedTree>;
  /** Occurrence ids of `manifest.hooks`, parallel to it (item key `hook:<id>`). */
  hookIds: string[];
  /**
   * Per harness with an `x-<h>.hooks` block: `<suit>.<n>` for each of its
   * native hooks (`nativeHookIds`). Item `xhook:<h>:<id>`; a native command
   * is the owner `xhook:<h>:<id>:<k>`, held inactive under that key. A
   * native hook held inactive refuses the suit at review (C10).
   */
  xHookIds: Partial<Record<Harness, string[]>>;
  deps: DepRecord[];
  inactive: InactiveOwner[];
  warnings: string[];
}

/** A remote or unknown suit carries literal secrets. Names paths only, never values. */
export class LiteralSecretError extends Error {
  constructor(
    public paths: string[],
    lines: string[],
  ) {
    super(`suit carries literal secrets, which are refused for a suit not made here:\n  ${lines.join("\n  ")}`);
    this.name = "LiteralSecretError";
  }
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];
const X_FILE_REF = "x-blocks can't reference files yet; put the file in a library component";

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

interface Loaded {
  manifest: ManifestV2;
  rawHash: string;
  warnings: string[];
  /** The directory a relative x-block string is checked against. */
  suitDir: string;
}

/** Reads `<root>/suit.yaml`: a regular file (not a link), v2 or v1, named `name`. */
function loadQuarantine(name: string, root: string): Loaded {
  checkName(name, "suit name", "<suit name>");
  const file = path.join(root, "suit.yaml");
  const st = lstatOrNull(file);
  if (st === null) throw new ManifestError(file, "", `suit '${name}' not found in the quarantine`);
  if (!st.isFile()) throw new ManifestError(file, "", "suit.yaml must be a regular file (not a link or directory)");
  const bytes = fs.readFileSync(file);
  let doc: unknown;
  try {
    doc = parse(bytes.toString("utf8"));
  } catch (err) {
    throw new ManifestError(file, "", yamlErrorText(err));
  }
  if (!isPlainObject(doc)) throw new ManifestError(file, "", "manifest must be a mapping");
  let manifest: ManifestV2;
  let warnings: string[] = [];
  if (doc.version === 2) manifest = parseManifestV2(doc, file);
  else if (doc.version === 1 || !Object.prototype.hasOwnProperty.call(doc, "version")) {
    ({ manifest, warnings } = convertV1ToV2(doc, file));
  } else throw new ManifestError(file, "version", `unsupported version ${JSON.stringify(doc.version)} (expected 1 or 2)`);
  if (manifest.name !== name) {
    throw new ManifestError(file, "name", `manifest name '${manifest.name}' must match the suit name '${name}'`);
  }
  return { manifest, rawHash: sha256Hex(bytes), warnings, suitDir: root };
}

function loadSource(name: string, src: StageSource): Loaded {
  if (src.kind === "quarantine") return loadQuarantine(name, src.root);
  const doc = loadSuitDoc(name);
  return { manifest: doc.manifest, rawHash: doc.rawHash, warnings: [...doc.warnings], suitDir: path.dirname(suitFile(name)) };
}

/** Removes each inactive owner (`mcp:`, `hook:`, `x:`) from `m`, in place. */
function removeOwners(m: ManifestV2, owners: Set<string>, hookIds: string[]): void {
  for (const n of Object.keys(m.mcp)) if (owners.has(`mcp:${n}`)) delete m.mcp[n];
  m.hooks = m.hooks.filter((_h, i) => !owners.has(`hook:${hookIds[i]}`));
  for (const h of HARNESSES) if (owners.has(`x:${h}`)) delete m.x[h];
}

/**
 * Runs an fs probe for the x-block check. A "not a path" error gives
 * `fallback`; any other error becomes a ManifestError naming only the field,
 * so the value (which an fs error message would quote) never escapes.
 */
function probe<T>(fn: () => T, fallback: T, file: string, at: string): T {
  try {
    return fn();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== undefined && NOT_A_PATH_CODES.has(code)) return fallback;
    throw new ManifestError(file, at, `${at}: can't check whether this names a file (${code ?? "unknown error"})`);
  }
}

/**
 * Spec gap 11: a string anywhere in an `x-` block is refused when it is a
 * relative path to an existing entry under one of `relDirs` (the suit dir and
 * the library), or an absolute or `~/` path that lands, existing or not, under
 * one of `owned` (the suit dir, the strongsuit home, a quarantine root). Other
 * absolute paths are host programs (Q2) and stay allowed.
 */
function refuseXFileRefs(m: ManifestV2, relDirs: string[], owned: string[], file: string): void {
  const ownedForms = [
    ...new Set(
      owned.flatMap((d) => {
        const abs = path.resolve(d);
        const fail = (why: string): never => {
          throw new ManifestError(file, "", `can't resolve an owned directory (${why})`);
        };
        return [abs, realPathOf(abs, (code) => fail(code ?? "unknown error"), () => fail("broken link"))];
      }),
    ),
  ];
  const visit = (v: unknown, at: string): void => {
    if (typeof v === "string") {
      if (v.trim() === "" || v.includes("\0")) return;
      const refuse = (): never => {
        throw new ManifestError(file, at, `${at}: ${X_FILE_REF}`);
      };
      // Raw (not normalised): the OS resolves a link before a following `..`.
      const raw = expandHome(v);
      if (raw !== undefined) {
        // Fail closed: `..` after a link can't be judged by text.
        if (hasDotDot(raw)) {
          throw new ManifestError(file, at, `${at}: an absolute x- path can't contain '..'; write the path without it`);
        }
        const abs = path.resolve(raw);
        const real = realPathOf(raw, (code) => {
          throw new ManifestError(file, at, `${at}: can't check whether this names a file (${code ?? "unknown error"})`);
        }, () => {
          throw new ManifestError(file, at, `${at}: an x- path can't go through a broken link`);
        });
        if ([abs, real].some((p) => ownedForms.some((d) => within(d, p)))) refuse();
        return;
      }
      if (relDirs.some((d) => probe(() => fs.lstatSync(path.resolve(d, v)) !== null, false, file, at))) refuse();
    } else if (Array.isArray(v)) {
      v.forEach((el, i) => visit(el, `${at}[${i}]`));
    } else if (isPlainObject(v)) {
      for (const k of Object.keys(v)) visit(v[k], `${at}.${k}`);
    }
  };
  for (const h of HARNESSES) {
    const block = m.x[h];
    if (block !== undefined) visit(block, `x-${h}`);
  }
}

/** True when `<root>/<kind>/<name>` (or `<name>.md`) has any entry at all. */
function componentExists(root: string, kind: FileKind, name: string): boolean {
  const kindDir = path.join(root, kind);
  if (lstatOrNull(path.join(kindDir, name)) !== null) return true;
  return kind !== "skills" && lstatOrNull(path.join(kindDir, `${name}.md`)) !== null;
}

/** A staged component file (or its name or link target) carries a token; `rel` names it, never the value. */
class TokenInComponent extends Error {
  public rel: string;
  constructor(rel: string) {
    const safe = redactTokens(rel);
    super(`a token in ${safe}`);
    this.rel = safe;
  }
}

/** A global copy of TOKEN_PATTERN, so the shared (non-global) regex is never mutated. */
const TOKEN_GLOBAL = new RegExp(TOKEN_PATTERN.source, `${TOKEN_PATTERN.flags.replace("g", "")}g`);

/** `text` with every token replaced by `<token>`: a path that names a token never reaches a message or the lock. */
export function redactTokens(text: string): string {
  return text.replace(TOKEN_GLOBAL, "<token>");
}

/** Throws TokenInComponent when `text` (a file's bytes as latin1, a name or a link target) matches TOKEN_PATTERN. */
function refuseToken(text: string, rel: string): void {
  if (TOKEN_PATTERN.test(text)) throw new TokenInComponent(rel);
}

/**
 * Copies one file: reads its bytes once (without following a link swapped in
 * after the walk), hashes them and writes them. The entry describes what was
 * written.
 */
function copyFile(from: string, to: string, rel: string): TreeEntry {
  const nofollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(from, fs.constants.O_RDONLY | nofollow);
  } catch (err) {
    throw new TreeError(rel, `can't be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  let data: Buffer;
  let exec: boolean;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new TreeError(rel, "changed type during staging");
    data = fs.readFileSync(fd);
    exec = (st.mode & 0o111) !== 0;
  } finally {
    fs.closeSync(fd);
  }
  // Final-review ruling #1: compile scans every artifact file, so the bytes
  // are scanned here, before they are written (latin1: every byte one char).
  refuseToken(data.toString("latin1"), rel);
  const mode = exec ? 0o755 : 0o644;
  fs.writeFileSync(to, data, { flag: "wx", mode });
  // The umask may have dropped bits; the staged mode must match the entry.
  fs.chmodSync(to, mode);
  return { path: rel, type: "file", mode: exec ? "755" : "644", sha256: sha256Hex(data), size: data.length };
}

/** Copies a walked component tree from `live` to `dest`; returns the entries of the copy. */
function copyTree(live: string, single: boolean, entries: TreeEntry[], dest: string): TreeEntry[] {
  for (const e of entries) {
    refuseToken(e.path, e.path);
    if (e.type === "symlink") refuseToken(e.target ?? "", e.path);
  }
  if (single) return [copyFile(live, dest, entries[0].path)];
  fs.mkdirSync(dest);
  const out: TreeEntry[] = [];
  for (const e of entries) {
    const from = path.join(live, ...e.path.split("/"));
    const to = path.join(dest, ...e.path.split("/"));
    if (e.type === "dir") {
      fs.mkdirSync(to);
      out.push({ path: e.path, type: "dir" });
    } else if (e.type === "symlink") {
      // The walk has checked this link: relative, inside the component, not a loop.
      const target = fs.readlinkSync(from);
      if (target.split(/[\\/]/).join("/") !== e.target) throw new TreeError(e.path, "link changed during staging");
      fs.symlinkSync(target, to);
      out.push({ path: e.path, type: "symlink", target: e.target });
    } else {
      out.push(copyFile(from, to, e.path));
    }
  }
  return out;
}

/** Reason an owner's dependencies keep it inactive, or undefined when all are pinned. */
function depProblem(records: DepRecord[]): string | undefined {
  const bad = records.find((d) => d.status !== "pinned");
  if (bad === undefined) return undefined;
  return `dependency ${bad.kind} '${bad.spec}' is ${bad.status}: ${bad.reason ?? "no reason given"}`;
}

/**
 * Stages suit `name` from the library or a quarantine. Throws
 * `LiteralSecretError` (remote/unknown), `ManifestError` or `TreeError`; on
 * any throw nothing is left under `stagingDir()`.
 */
export async function stageSuit(
  name: string,
  src: StageSource,
  origin: Stage["origin"],
  resolver: IntegrityResolver,
  opts: {
    allowYoungDeps?: boolean;
    now?: Date;
    /** The lock entry's deps: a package keeps its recorded pin while its copy verifies (D2). */
    previous?: DepRecord[];
    /** --update: re-resolve floating packages. */
    update?: boolean;
    /** Told the stage dir as soon as it exists, so a signal during staging can remove it. */
    onDir?: (dir: string) => void;
  } = {},
): Promise<Stage> {
  // 1. The manifest.
  const loaded = loadSource(name, src);
  const live = loaded.manifest;
  const manifestFile = src.kind === "quarantine" ? path.join(src.root, "suit.yaml") : suitFile(name);

  // 2. Literal secrets: refused before anything is created, or held inactive.
  const found = findLiteralSecrets(live);
  const policy = secretPolicy(origin, found);
  if (policy.errors.length > 0) {
    throw new LiteralSecretError([...new Set(found.map((f) => f.path))], policy.errors);
  }
  const hookIds = hookOccurrenceIds(live.name, live.hooks);
  const inactive: InactiveOwner[] = policy.inactive.map((i) => {
    const at = i.key.startsWith("hook:") ? hookIds.indexOf(i.key.slice("hook:".length)) : -1;
    return at === -1 ? { ...i } : { ...i, required: !live.hooks[at].optional };
  });
  const manifest = redact(live, found);
  // Occurrence ids of the hooks that remain, from the full list.
  const keptHookIds = hookIds.filter((id) => !policy.inactive.some((i) => i.key === `hook:${id}`));
  removeOwners(manifest, new Set(policy.inactive.map((i) => i.key)), hookIds);

  // 3. x-block file references (spec gap 11).
  // The default home counts too, even when STRONGSUIT_HOME points elsewhere; so does the cache (D7).
  const owned = [loaded.suitDir, strongsuitHome(), defaultStrongsuitHome(), strongsuitCache(), defaultStrongsuitCache()];
  refuseXFileRefs(manifest, [loaded.suitDir, libraryDir()], owned, manifestFile);
  if (manifest.x.claude !== undefined && Object.prototype.hasOwnProperty.call(manifest.x.claude, "claudemd")) {
    throw new ManifestError(manifestFile, "x-claude.claudemd", CLAUDEMD_NEEDS_MIGRATE);
  }

  // Native hooks: ids from this suit's own block; refusals held inactive (a restriction: the review refuses the suit).
  const xHookIds: Partial<Record<Harness, string[]>> = {};
  const nativeCommands: { owner: string; command: string }[] = [];
  for (const h of HARNESSES) {
    const block = manifest.x[h];
    if (block === undefined || !Object.prototype.hasOwnProperty.call(block, "hooks")) continue;
    const ids = nativeHookIds(name, block.hooks);
    xHookIds[h] = ids;
    const native = readNativeHooks(h, block.hooks, ids);
    for (const r of native.refused) inactive.push({ key: r.item, reason: r.reason });
    nativeCommands.push(...native.commands);
  }

  // 4 and 5 create files: from here on every failure removes the stage.
  fs.mkdirSync(stagingDir(), { recursive: true });
  const dir = fs.mkdtempSync(path.join(stagingDir(), "stage-"));
  try {
    opts.onDir?.(dir);
    const trees: Record<string, StagedTree> = Object.create(null);
    /** Component key → the file carrying a token (its name only). */
    const tokenFiles = new Map<string, string>();
    const fileWarnings: string[] = [];
    const sourceRoot = src.kind === "quarantine" ? src.root : libraryDir();
    for (const kind of FILE_KINDS) {
      for (const comp of manifest[kind]) {
        const key = `${kind}:${comp}`;
        if (!componentExists(sourceRoot, kind, comp)) {
          inactive.push({ key, reason: "not in library" });
          continue;
        }
        const c = readComponent(kind, comp, {
          allowAdoptedRoot: src.kind === "library",
          ...(src.kind === "quarantine" ? { root: src.root } : {}),
        });
        fs.mkdirSync(path.join(dir, kind), { recursive: true });
        const dest = path.join(dir, kind, c.single ? `${comp}.md` : comp);
        let entries: TreeEntry[];
        try {
          entries = copyTree(c.root, c.single, c.entries, dest);
        } catch (err) {
          if (!(err instanceof TokenInComponent)) throw err;
          // The file was never written; drop what this tree had so far.
          if (lstatOrNull(dest) !== null) removeStageDir(dest);
          tokenFiles.set(key, redactTokens(`${key}/${err.rel}`));
          continue;
        }
        trees[key] = { kind, name: comp, root: dest, entries, hash: treeHash(entries) };
      }
    }
    if (tokenFiles.size > 0) {
      const files = [...tokenFiles.values()];
      const lines = files.map((f) => `a token in the file ${f}; remove it (a secret belongs in an \${ENV} or \${keychain:…} reference)`);
      if (origin !== "local") throw new LiteralSecretError(files, lines);
      fileWarnings.push(...lines);
      for (const [key, file] of tokenFiles) inactive.push({ key, reason: `a token in the file ${file}; remove it` });
    }

    // 5. Dependencies, one owner at a time.
    const owners: { key: string; records: DepRecord[] }[] = [];
    for (const n of Object.keys(manifest.mcp)) {
      const s = manifest.mcp[n];
      if (s.transport !== "stdio") continue;
      owners.push({ key: `mcp:${n}`, records: detectDeps(`mcp:${n}`, s.command, s.args, s.cwd) });
    }
    manifest.hooks.forEach((h, i) => {
      const key = `hook:${keptHookIds[i]}`;
      owners.push({ key, records: detectHookDeps(key, h.command) });
    });
    for (const c of nativeCommands) owners.push({ key: c.owner, records: detectHookDeps(c.owner, c.command) });
    const resolveOpts: DepResolveOptions = { mode: "prefetch" };
    if (opts.allowYoungDeps !== undefined) resolveOpts.allowYoungDeps = opts.allowYoungDeps;
    if (opts.now !== undefined) resolveOpts.now = opts.now;
    if (opts.previous !== undefined) resolveOpts.previous = opts.previous;
    if (opts.update !== undefined) resolveOpts.update = opts.update;
    const depWarnings: string[] = [];
    resolveOpts.warn = (m) => depWarnings.push(m);
    const deps: DepRecord[] = [];
    for (const o of owners) {
      if (o.records.length === 0) continue;
      const resolved = await resolver.resolve(o.records, resolveOpts);
      deps.push(...resolved);
      const problem = depProblem(resolved);
      if (problem !== undefined) {
        const at = o.key.startsWith("hook:") ? keptHookIds.indexOf(o.key.slice("hook:".length)) : -1;
        inactive.push(at === -1 ? { key: o.key, reason: problem } : { key: o.key, reason: problem, required: !manifest.hooks[at].optional });
      }
    }

    // 5b. The launch rules (launch-rules.ts, final-review ruling #2) for every owner still active.
    const held = new Set(inactive.map((i) => i.key));
    const treeKeys = Object.keys(trees);
    const targets: { key: string; target: LaunchTarget; required: boolean }[] = [];
    for (const n of Object.keys(manifest.mcp)) targets.push({ key: `mcp:${n}`, target: { server: manifest.mcp[n] }, required: false });
    manifest.hooks.forEach((h, i) => targets.push({ key: `hook:${keptHookIds[i]}`, target: { hook: h.command }, required: !h.optional }));
    // A native command that can't launch is held, not thrown: the review refuses it as a restriction.
    for (const c of nativeCommands) targets.push({ key: c.owner, target: { hook: c.command }, required: false });
    for (const t of targets) {
      if (held.has(t.key)) continue;
      const problem = launchProblem(t.key, t.target, deps.filter((d) => d.owner === t.key), treeKeys);
      if (problem === undefined) continue;
      if (t.required) throw new ManifestError(manifestFile, "hooks", `required hook ${t.key}: ${problem}; a required hook can't be left out`);
      inactive.push(t.key.startsWith("hook:") ? { key: t.key, reason: problem, required: false } : { key: t.key, reason: problem });
    }

    return {
      dir,
      suit: name,
      origin,
      manifest,
      sourceManifestHash: loaded.rawHash,
      trees,
      hookIds: keptHookIds,
      xHookIds,
      deps,
      inactive,
      warnings: [...loaded.warnings, ...policy.warnings, ...fileWarnings, ...depWarnings],
    };
  } catch (err) {
    try {
      removeStageDir(dir);
    } catch {
      // Keep the original error; a failed cleanup must not replace it.
    }
    throw err;
  }
}

function removeStageDir(dir: string): void {
  makeWritableRecursive(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Removes a stage's directory. Refuses any path that isn't directly under `stagingDir()` (principle 5). */
export function discardStage(s: Pick<Stage, "dir">): void {
  const parent = path.resolve(stagingDir());
  const dir = path.resolve(s.dir);
  if (path.dirname(dir) !== parent || !path.basename(dir).startsWith("stage-")) {
    throw new Error(`${s.dir}: not a staging dir; refusing to delete it`);
  }
  removeStageDir(dir);
}
