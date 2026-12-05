/**
 * The compiler and its cache (plan Task 22).
 *
 * `compile(input, adapter)` produces the harness artifact for one
 * `CompileInput` in a content-addressed entry:
 *
 *   <cacheDir>/<key>/artifact/     the adapter's `finalDir`
 *   <cacheDir>/<key>/result.json   canonical `{args, env, notes, digest}`
 *
 * with `digest = treeHash(walkTree(artifact))`. Every compile is a verified
 * rebuild (Codex 7): no stored digest, `result.json` or index entry is
 * trusted. The adapter always writes a fresh copy to `<cacheDir>/.tmp-*`; an
 * existing entry is reused only when it equals that rebuild, and otherwise it
 * is renamed to `<cacheDir>/.bad-*` and the rebuild takes its place. Moving
 * aside stamps the `.bad-*` dir's mtime with the time it moved: a session may
 * still be reading it, and `pruneCache` removes it only a day after that.
 *
 * The compiled output must carry no secret. The scan covers every arg, every
 * env value, every file in full (binary files as latin1), every link target
 * and entry name, every note, and the canonical `result.json` text (env
 * `refs` included), for `TOKEN_PATTERN` and for absolute paths under
 * `<home>/sessions/`.
 *
 * Fail closed before anything is cached: the input's hash is recomputed and
 * must match (a stale hash would make callers thrash each other's entries),
 * the adapter must be for the input's harness and adapter version, and the
 * tmp entry must hold exactly `artifact/` and `result.json`. Resolved literal-secret values from the stage are
 * never held by compile, so there is nothing else to look for here.
 *
 * `cacheDir()` is `<cache>/artifacts` (D7; `strongsuitCache()`, under XDG by
 * default). `<cacheDir>/index.json` (`key → { digest, lastUsed }`) sits
 * beside the entries, never inside one: nothing is written into a sealed
 * artifact. It is written under a file lock and only feeds `pruneCache`.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Adapter, AdapterOutput, EnvValue, Note } from "./adapter.js";
import { bindArtifact, compileInputHash, type CompileInput } from "./build.js";
import { withFileLock } from "./fslock.js";
import { canonicalJson } from "./hash.js";
import { cacheDir, defaultStrongsuitHome, strongsuitHome } from "./home.js";
import { TOKEN_PATTERN } from "./manifest/secrets.js";
import { makeWritableRecursive, publishDir, setReadOnlyModes } from "./publish.js";
import { treeHash, walkTree } from "./tree.js";

export interface CompileResult {
  key: string;
  artifactDir: string;
  args: string[];
  env: Record<string, EnvValue>;
  notes: Note[];
  reused: boolean;
}

/** The adapter's output carries a token or a session path. `where` names the place, never the value. */
export class SecretInOutputError extends Error {
  constructor(
    public where: string,
    what: "a token" | "a path under the sessions dir",
  ) {
    super(`compiled output has ${what} in ${where}; refusing to cache it`);
    this.name = "SecretInOutputError";
  }
}

const ARTIFACT = "artifact";
const RESULT = "result.json";
const INDEX = "index.json";
const KEY_RE = /^[0-9a-f]{64}$/;
/** The only names compile creates, moves or removes directly under the cache dir. */
const OWNED_NAME_RE = /^(?:[0-9a-f]{64}|\.tmp-[A-Za-z0-9]+|\.bad-[0-9a-f]+)$/;

/** The cache key: the input's hash, which must be a sha256 hex digest (it names a dir). */
export function cacheKey(input: CompileInput): string {
  if (typeof input.hash !== "string" || !KEY_RE.test(input.hash)) {
    throw new Error("compile: the input hash is not a sha256 digest; refusing to use it as a cache key");
  }
  return input.hash;
}

/**
 * Throws unless `p` sits directly in the cache dir under a name compile
 * owns (a key, `.tmp-*`, `.bad-*`): nothing else is ever renamed or removed.
 */
function assertInsideCache(p: string): void {
  const resolved = path.resolve(p);
  if (path.dirname(resolved) !== path.resolve(cacheDir()) || !OWNED_NAME_RE.test(path.basename(resolved))) {
    throw new Error(`compile: refusing to touch ${p}, which is not a cache entry`);
  }
}

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

function removeTmp(tmp: string): void {
  if (!lexists(tmp)) return;
  assertInsideCache(tmp);
  makeWritableRecursive(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ------------------------------------------------------------------ scan

/** `<home>/sessions` for the current and default home, as given and realpathed. */
function sessionRoots(): string[] {
  const roots = new Set<string>();
  for (const home of [strongsuitHome(), defaultStrongsuitHome()]) {
    roots.add(path.join(path.resolve(home), "sessions"));
    try {
      roots.add(path.join(fs.realpathSync(home), "sessions"));
      // On Windows the native form also expands 8.3 short names.
      roots.add(path.join(fs.realpathSync.native(home), "sessions"));
    } catch {
      // A home that doesn't exist yet has no other spelling.
    }
  }
  return [...roots];
}

/** `<root>/**` as a whole: the settings' deny glob for every session (R52), which names no one session. */
function wholeDirGlob(s: string, end: number): boolean {
  if (s.slice(end, end + 3) !== "/**") return false;
  const after = s[end + 3];
  return after === undefined || !/[A-Za-z0-9._/*-]/.test(after);
}

/** True when `s` names `<root>` itself or a path below it (the whole-dir glob aside). */
function hasPathUnder(s: string, roots: string[]): boolean {
  for (const root of roots) {
    for (let i = s.indexOf(root); i !== -1; i = s.indexOf(root, i + 1)) {
      const end = i + root.length;
      const next = s[end];
      if ((next === undefined || !/[A-Za-z0-9._-]/.test(next)) && !wholeDirGlob(s, end)) return true;
    }
  }
  return false;
}

/** Throws SecretInOutputError on a token or (where `paths`) a session path in `s`. */
function scanText(s: string, where: string, roots: string[]): void {
  if (TOKEN_PATTERN.test(s)) throw new SecretInOutputError(where, "a token");
  if (hasPathUnder(s, roots)) throw new SecretInOutputError(where, "a path under the sessions dir");
}

function scanOutput(out: AdapterOutput, writeDir: string): void {
  const roots = sessionRoots();
  out.args.forEach((a, i) => scanText(a, `arg ${i}`, roots));
  for (const k of Object.keys(out.env)) {
    const v = out.env[k];
    scanText(k, `env ${k}`, roots);
    scanText("literal" in v ? v.literal : v.template, `env ${k}`, roots);
  }
  out.notes.forEach((n, i) => {
    scanText(n.code, `note ${i}`, roots);
    scanText(n.message, `note ${i}`, roots);
  });
  for (const e of walkTree(writeDir)) {
    scanText(e.path, `path ${e.path}`, roots);
    if (e.type === "symlink") scanText(e.target ?? "", `link ${e.path}`, roots);
    if (e.type === "file") {
      // In full, no size cutoff; latin1 maps every byte to one char.
      const body = fs.readFileSync(path.join(writeDir, ...e.path.split("/"))).toString("latin1");
      scanText(body, `file ${e.path}`, roots);
    }
  }
}

// ----------------------------------------------------------------- cache

/**
 * True when `dest` is a real directory holding exactly the artifact dir and
 * `result.json`, with that file byte-equal to the rebuild's and the
 * artifact's tree hash equal to the rebuild's. Anything unreadable is a
 * mismatch.
 */
function sameEntry(dest: string, digest: string, result: string): boolean {
  try {
    if (!fs.lstatSync(dest).isDirectory()) return false;
    if (fs.readdirSync(dest).sort().join("\0") !== [ARTIFACT, RESULT].join("\0")) return false;
    const artifact = path.join(dest, ARTIFACT);
    const resultFile = path.join(dest, RESULT);
    if (!fs.lstatSync(artifact).isDirectory() || !fs.lstatSync(resultFile).isFile()) return false;
    if (fs.readFileSync(resultFile, "utf8") !== result) return false;
    return treeHash(walkTree(artifact)) === digest;
  } catch {
    return false;
  }
}

/**
 * Renames `entry` to `<cacheDir>/.bad-<random>`; it is kept for milestone 6's
 * prune. A read-only directory gets owner write on its root for the rename
 * (macOS refuses to move one without it) and its mode back afterwards; its
 * contents are not touched.
 */
function moveAside(entry: string): void {
  assertInsideCache(entry);
  const bad = path.join(cacheDir(), `.bad-${randomBytes(8).toString("hex")}`);
  assertInsideCache(bad);
  const st = fs.lstatSync(entry);
  const mode = st.mode & 0o7777;
  const lift = st.isDirectory() && (mode & 0o200) === 0;
  if (lift) fs.chmodSync(entry, mode | 0o200);
  let at = entry;
  try {
    fs.renameSync(entry, bad);
    at = bad;
    // A rename keeps the old mtime; prune ages a moved-aside entry from now. lutimes: an entry that is a link is never followed.
    const now = new Date();
    fs.lutimesSync(bad, now, now);
  } finally {
    if (lift) fs.chmodSync(at, mode);
  }
}

export type IndexEntry = { digest: string; lastUsed: string };

/** `<cacheDir>/index.json`: beside the entries, never inside one. */
export function cacheIndexPath(): string {
  return path.join(cacheDir(), INDEX);
}

/** The index as stored; an unreadable or malformed one counts as empty (it is only a prune hint). */
export function readCacheIndex(): Record<string, IndexEntry> {
  return readIndex(cacheIndexPath());
}

function readIndex(file: string): Record<string, IndexEntry> {
  const out: Record<string, IndexEntry> = Object.create(null);
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return out;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return out;
  for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
    if (!KEY_RE.test(k) || v === null || typeof v !== "object") continue;
    const { digest, lastUsed } = v as Record<string, unknown>;
    if (typeof digest === "string" && typeof lastUsed === "string") out[k] = { digest, lastUsed };
  }
  return out;
}

/** Changes the index under its lock and writes it with an atomic rename. */
function changeIndex(change: (index: Record<string, IndexEntry>) => void): void {
  const file = cacheIndexPath();
  withFileLock(file, () => {
    const index = readIndex(file);
    change(index);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, canonicalJson(index), { flag: "wx" });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  });
}

/** Sets `key → { digest, lastUsed: now }` in the index. */
function recordInIndex(key: string, digest: string): void {
  changeIndex((index) => {
    index[key] = { digest, lastUsed: new Date().toISOString() };
  });
}

/** Forgets pruned entries (`pruneCache`). */
export function dropFromIndex(keys: string[]): void {
  if (keys.length === 0) return;
  changeIndex((index) => {
    for (const k of keys) delete index[k];
  });
}

/**
 * Compiles `input` with `adapter` into its cache entry. Binds
 * `${STRONGSUIT_ARTIFACT}` in `input.launch` to the entry's artifact dir
 * first. Throws `SecretInOutputError` when the output carries a token or a
 * session path; any throw removes the tmp dir.
 */
export function compile(input: CompileInput, adapter: Adapter): CompileResult {
  const key = cacheKey(input);
  const { hash: _hash, ...fields } = input;
  if (compileInputHash(fields) !== key) throw new Error("compile: the input hash doesn't match its fields; build it with makeCompileInput");
  if (adapter.harness !== input.harness) throw new Error(`compile: the adapter is for ${adapter.harness}, but the input is for ${input.harness}`);
  if (adapter.adapterVersion !== input.adapterVersion) {
    throw new Error(`compile: adapter version ${adapter.adapterVersion} differs from the input's ${input.adapterVersion}`);
  }
  const cache = cacheDir();
  fs.mkdirSync(cache, { recursive: true });
  const entry = path.join(cache, key);
  const finalDir = path.join(entry, ARTIFACT);
  const bound: CompileInput = { ...input, launch: bindArtifact(input.launch, finalDir) };

  const tmp = fs.mkdtempSync(path.join(cache, ".tmp-"));
  try {
    const writeDir = path.join(tmp, ARTIFACT);
    fs.mkdirSync(writeDir);
    const out = adapter.compile(bound, { writeDir, finalDir });
    scanOutput(out, writeDir);
    setReadOnlyModes(writeDir);
    const digest = treeHash(walkTree(writeDir));
    const result = canonicalJson({ args: out.args, env: out.env, notes: out.notes, digest });
    // The exact text that is cached: env `refs` and anything else the parts above don't cover.
    scanText(result, RESULT, sessionRoots());
    fs.writeFileSync(path.join(tmp, RESULT), result);
    // Exactly the artifact dir and result.json: nothing the adapter put beside them is published.
    if (fs.readdirSync(tmp).sort().join("\0") !== [ARTIFACT, RESULT].join("\0") || !fs.lstatSync(writeDir).isDirectory()) {
      throw new Error("compile: the compiled entry must hold only artifact and result.json; refusing to publish it");
    }

    // One writer per key compares and replaces, so a fresh entry another
    // process just published is never moved aside by a stale comparison.
    // Last use is recorded before the entry lock is released: a prune waiting
    // on that lock then sees the entry as fresh and keeps it.
    const outcome = withFileLock(entry, () => {
      if (lexists(entry) && !sameEntry(entry, digest, result)) moveAside(entry);
      const published = publishDir(tmp, entry, (dest) => sameEntry(dest, digest, result));
      recordInIndex(key, digest);
      return published;
    });
    return { key, artifactDir: finalDir, args: out.args, env: out.env, notes: out.notes, reused: outcome === "reused" };
  } finally {
    removeTmp(tmp);
  }
}
