/**
 * Confined staging of a suit (plan Task 13).
 *
 * A stage is a private copy of everything a review looks at: the manifest
 * (redacted, with secret-carrying owners removed) and each component's
 * complete tree, copied byte for byte with the hash taken from the bytes
 * that were written. Review, snapshot and build then work from the stage,
 * never from the live library (Review Focus 5).
 *
 * Restrictions fail closed: a literal secret in a remote or unknown suit, an
 * x-block file reference, or an unsafe tree throws, and the staging dir is
 * removed on every failure path. Missing components and dependencies that
 * aren't pinned only make their owner inactive, with the reason.
 */

import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { detectDeps, detectHookDeps, type DepRecord } from "./deps/detect.js";
import type { DepResolveOptions, IntegrityResolver } from "./deps/resolve.js";
import { sha256Hex } from "./hash.js";
import { defaultStrongsuitHome, libraryDir, stagingDir, strongsuitHome, userHome } from "./home.js";
import { readComponent } from "./library.js";
import { hookOccurrenceIds } from "./manifest/hooks.js";
import { parseManifestV2 } from "./manifest/parse.js";
import { findLiteralSecrets, redact, secretPolicy } from "./manifest/secrets.js";
import { checkName, HARNESSES, ManifestError, type FileKind, type ManifestV2 } from "./manifest/types.js";
import { convertV1ToV2 } from "./manifest/v1.js";
import { makeWritableRecursive } from "./publish.js";
import { loadSuitDoc, suitFile } from "./suits.js";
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
    throw new ManifestError(file, "", `invalid YAML: ${(err as Error).message}`);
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

/** fs errors that mean "this string is not a path to anything" in the x-block check. */
const NOT_A_REF_CODES = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL", "ELOOP", "EACCES"]);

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
    if (code !== undefined && NOT_A_REF_CODES.has(code)) return fallback;
    throw new ManifestError(file, at, `${at}: can't check whether this names a file (${code ?? "unknown error"})`);
  }
}

/** Case-insensitive file systems by default: compare without case there (fails closed). */
const FOLD_CASE = process.platform === "darwin" || process.platform === "win32";

/** True when `p` is `dir` or below it; without case on darwin and win32. */
function within(dir: string, p: string): boolean {
  const [d, q] = FOLD_CASE ? [dir.toLowerCase(), p.toLowerCase()] : [dir, p];
  const rel = path.relative(d, q);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * The real path of `p` (absolute), by the OS: `realpathSync.native` also fixes
 * letter case on a case-insensitive volume. When `p` doesn't exist, its
 * longest existing ancestor is resolved and the rest appended, so a missing
 * file behind a link still lands where the link points. A "not a path" error
 * moves up one level; any other error goes to `onError`. A component that is
 * a link the OS can't resolve goes to `onBroken`: where a broken link lands
 * can't be judged, and a write through it would create the target.
 */
function realPathOf(p: string, onError: (code: string | undefined) => never, onBroken: () => never): string {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === undefined || !NOT_A_REF_CODES.has(code)) onError(code);
      let link = false;
      try {
        link = fs.lstatSync(cur).isSymbolicLink();
      } catch (lerr) {
        const lcode = (lerr as NodeJS.ErrnoException).code;
        if (lcode === undefined || !NOT_A_REF_CODES.has(lcode)) onError(lcode);
      }
      if (link) onBroken();
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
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
      const raw = v.startsWith("~/") ? `${userHome()}/${v.slice(2)}` : path.isAbsolute(v) ? v : undefined;
      if (raw !== undefined) {
        // Fail closed: `..` after a link can't be judged by text.
        if (raw.split(/[\\/]/).includes("..")) {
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
  const mode = exec ? 0o755 : 0o644;
  fs.writeFileSync(to, data, { flag: "wx", mode });
  // The umask may have dropped bits; the staged mode must match the entry.
  fs.chmodSync(to, mode);
  return { path: rel, type: "file", mode: exec ? "755" : "644", sha256: sha256Hex(data), size: data.length };
}

/** Copies a walked component tree from `live` to `dest`; returns the entries of the copy. */
function copyTree(live: string, single: boolean, entries: TreeEntry[], dest: string): TreeEntry[] {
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
  opts: { allowYoungDeps?: boolean; now?: Date } = {},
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
  // The default home counts too, even when STRONGSUIT_HOME points elsewhere.
  const owned = [loaded.suitDir, strongsuitHome(), defaultStrongsuitHome()];
  refuseXFileRefs(manifest, [loaded.suitDir, libraryDir()], owned, manifestFile);

  // 4 and 5 create files: from here on every failure removes the stage.
  fs.mkdirSync(stagingDir(), { recursive: true });
  const dir = fs.mkdtempSync(path.join(stagingDir(), "stage-"));
  try {
    const trees: Record<string, StagedTree> = Object.create(null);
    const suitRoots: Record<string, string> = Object.create(null);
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
        const entries = copyTree(c.root, c.single, c.entries, dest);
        trees[key] = { kind, name: comp, root: dest, entries, hash: treeHash(entries) };
        suitRoots[key] = c.root;
      }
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
    const resolveOpts: DepResolveOptions = { mode: "prefetch", suitRoots };
    if (opts.allowYoungDeps !== undefined) resolveOpts.allowYoungDeps = opts.allowYoungDeps;
    if (opts.now !== undefined) resolveOpts.now = opts.now;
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

    return {
      dir,
      suit: name,
      origin,
      manifest,
      sourceManifestHash: loaded.rawHash,
      trees,
      hookIds: keptHookIds,
      deps,
      inactive,
      warnings: [...loaded.warnings, ...policy.warnings],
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
export function discardStage(s: Stage): void {
  const parent = path.resolve(stagingDir());
  const dir = path.resolve(s.dir);
  if (path.dirname(dir) !== parent || !path.basename(dir).startsWith("stage-")) {
    throw new Error(`${s.dir}: not a staging dir; refusing to delete it`);
  }
  removeStageDir(dir);
}
