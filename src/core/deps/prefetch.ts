/**
 * Package prefetch (owner decisions Q1 and Q4). At review, an npm package or
 * a pypi environment is installed with its full dependency set into a
 * temporary directory under `depsDir()`, every package in the set is checked
 * against the release-age gate, and the tree is hashed and published
 * read-only at `depsDir()/<id>`. Launches run that copy.
 *
 * Every failure is a `Refusal` whose message becomes the record's reason.
 * Program output (stderr) is never put into a reason: it can echo tokens.
 */

import fs from "node:fs";
import path from "node:path";
import { depsDir } from "../home.js";
import { makeWritableRecursive, publishDir, PublishError } from "../publish.js";
import { treeHash, TreeError, walkTree } from "../tree.js";
import type { DepRecord } from "./detect.js";

export type Runner = (
  bin: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string> },
) => { status: number; stdout: string; stderr: string };
export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export const MIN_RELEASE_AGE_DAYS = 5;

/**
 * Shown in the review detail of a prefetched package (plan Task 13). npm runs
 * with --ignore-scripts; pypi installs wheels only, so no build backend runs.
 */
export const INSTALL_SCRIPTS_NOTE = "install scripts not run";

export interface PrefetchContext {
  run: Runner;
  fetch: Fetcher;
  now: Date;
  allowYoungDeps: boolean;
  /** PATH lookup of a host program; returns its realpath. */
  findProgram(name: string): string | undefined;
}

type Closure = NonNullable<DepRecord["closure"]>;

/** A prefetch failure; the message is the record's reason. */
export class Refusal extends Error {}

const NPM_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const PYPI_HASH = /^sha256:[0-9a-f]{64}$/;
const FETCH_LIMIT = 8;
const NPM_ROOT_NAME = "strongsuit-prefetch-root";
// Corporate mirrors are not supported in M1: publish times and digests come from these public registries.
const NPM_REGISTRY = "https://registry.npmjs.org/";
const PYPI_INDEX = "https://pypi.org/simple";
const PYPI_JSON = "https://pypi.org/pypi";

export function youngReason(name: string, version: string): string {
  return `${name}@${version} was published less than ${MIN_RELEASE_AGE_DAYS} days ago; pass --allow-young-deps to use it`;
}

/** Nothing a floating record asks for (`wanted`: `latest` or a range) is old enough. */
function noOldRelease(name: string, wanted: string): string {
  const what = wanted === "latest" ? name : `${name} matching '${wanted}'`;
  return `no release of ${what} is at least ${MIN_RELEASE_AGE_DAYS} days old; pass --allow-young-deps to use a newer one`;
}

/**
 * Options for one prefetch. `before` replaces the release-age cutoff as the
 * newest publish time a resolution may use: a repair passes the recorded
 * top-level publish time plus one second, so the same request resolves as it
 * did then.
 */
export interface PrefetchOptions {
  before?: Date;
}

/** The newest publish time a resolution may use: `before`, else the cutoff, else none (--allow-young-deps). */
function limitOf(ctx: PrefetchContext, opts: PrefetchOptions): Date | undefined {
  if (opts.before !== undefined) return opts.before;
  return ctx.allowYoungDeps ? undefined : cutoffOf(ctx.now);
}

/** The record without any resolution fields, marked unpinned. */
export function unpin(dep: DepRecord, reason: string): DepRecord {
  const { artifact: _a, closure: _c, ageOverride: _o, resolvedPath: _r, launchPath: _l, ...rest } = dep;
  return { ...rest, status: "unpinned", reason };
}

/** The tree hash of a dependency copy: links to the host (a venv's python) are recorded, never followed. */
export function copyTreeHash(dir: string): string {
  return treeHash(walkTree(dir, { recordExternalLinks: true }));
}

/**
 * Checks a published copy: `missing` when nothing is there, `changed` when it
 * is not a real directory or its tree hash differs, `broken` when a link in
 * it (a venv's link to the host python) leads nowhere.
 */
export function checkCopy(dir: string, expected: string): "ok" | "missing" | "changed" | "broken" {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st === undefined) return "missing";
  if (!st.isDirectory()) return "changed";
  let entries: ReturnType<typeof walkTree>;
  try {
    entries = walkTree(dir, { recordExternalLinks: true });
  } catch {
    return "changed";
  }
  if (treeHash(entries) !== expected) return "changed";
  for (const e of entries) if (e.type === "symlink" && !fs.existsSync(path.join(dir, e.path))) return "broken";
  return "ok";
}

export function reasonOf(err: unknown): string {
  if (err instanceof Refusal) return err.message;
  if (err instanceof TreeError) return `the prefetched tree can't be published: ${err.message}`;
  if (err instanceof PublishError) return "a different copy with the same id is already in the dependency store; remove it and review again";
  const code = (err as NodeJS.ErrnoException)?.code;
  return `prefetch failed (${code ?? (err instanceof Error ? err.name : "error")})`;
}

function cutoffOf(now: Date): Date {
  return new Date(now.getTime() - MIN_RELEASE_AGE_DAYS * 86_400_000);
}

/** Runs `fn` in a fresh `<depsDir>/.tmp-<random>`, removed afterwards unless published. */
async function inTmp<T>(fn: (tmp: string) => Promise<T>): Promise<T> {
  fs.mkdirSync(depsDir(), { recursive: true });
  // Realpath'd: npm records a prefix reached through a link (macOS /var →
  // /private/var) as a `file:` path in the lockfile, which varies per run.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(depsDir(), ".tmp-")));
  try {
    return await fn(tmp);
  } finally {
    if (fs.existsSync(tmp)) {
      makeWritableRecursive(tmp);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

/** Hashes `tmp`, then publishes it read-only at `<depsDir>/<id>`, reusing an identical copy. */
function publishCopy(tmp: string, entry: string): NonNullable<DepRecord["artifact"]> {
  const hash = copyTreeHash(tmp);
  const id = hash.slice(0, 32);
  publishDir(tmp, path.join(depsDir(), id), (dest) => checkCopy(dest, hash) === "ok");
  return { id, treeHash: hash, entry };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function fetchJson(fetch: Fetcher, url: string, what: string): Promise<unknown> {
  let res: Awaited<ReturnType<Fetcher>>;
  try {
    res = await fetch(url);
  } catch {
    throw new Refusal(`the registry can't be reached for ${what}`);
  }
  if (!res.ok) throw new Refusal(`the registry answered ${res.status} for ${what}`);
  try {
    return await res.json();
  } catch {
    throw new Refusal(`the registry sent no readable metadata for ${what}`);
  }
}

function validTime(t: unknown): t is string {
  return typeof t === "string" && !Number.isNaN(Date.parse(t));
}

/**
 * Applies the age gate to a closure with publish times filled in. Returns
 * whether the override was needed (something young was used).
 */
function ageGate(closure: Closure, ctx: PrefetchContext): boolean {
  const cutoff = cutoffOf(ctx.now).getTime();
  const young = closure.filter((c) => Date.parse(c.publishedAt) > cutoff);
  if (young.length > 0 && !ctx.allowYoungDeps) throw new Refusal(youngReason(young[0].name, young[0].version));
  return young.length > 0;
}

function byNameVersion(a: { name: string; version: string }, b: { name: string; version: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0;
}

// ---------------------------------------------------------------- npm

function readJson(file: string, what: string): any {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new Refusal(`npm wrote no ${what}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal(`npm wrote a malformed ${what}`);
  }
}

/** The program to run inside `node_modules/<name>`, as a path relative to the copy. */
function npmEntry(tmp: string, dep: DepRecord & { version: string }): string {
  const name = dep.name!;
  const pkgDir = `node_modules/${name}`;
  const manifest = readJson(path.join(tmp, pkgDir, "package.json"), `package.json for ${name}`);
  const base = name.split("/").pop()!;
  const bins: Record<string, string> = Object.create(null);
  if (typeof manifest?.bin === "string") bins[base] = manifest.bin;
  else if (manifest?.bin && typeof manifest.bin === "object") {
    for (const [k, v] of Object.entries(manifest.bin)) if (typeof v === "string") bins[k] = v;
  }
  const names = Object.keys(bins);
  let file: string | undefined;
  if (dep.bin !== undefined) {
    file = bins[dep.bin];
    if (file === undefined) throw new Refusal(`${name}@${dep.version} has no program '${dep.bin}'`);
  } else if (names.length === 1) {
    file = bins[names[0]];
  } else {
    file = bins[base];
  }
  if (file === undefined) throw new Refusal("can't tell which program to run");
  const rel = path.posix.normalize(file.replace(/\\/g, "/"));
  if (path.posix.isAbsolute(rel) || rel === ".." || rel.startsWith("../")) {
    throw new Refusal(`the program '${file}' of ${name} is outside the package`);
  }
  const entry = `${pkgDir}/${rel}`;
  const st = fs.lstatSync(path.join(tmp, entry), { throwIfNoEntry: false });
  if (!st?.isFile()) throw new Refusal(`the program '${file}' of ${name} is missing`);
  return entry;
}

function npmClosure(lock: any): Omit<Closure[number], "publishedAt">[] {
  const packages = lock?.packages;
  if (!packages || typeof packages !== "object") throw new Refusal("package-lock.json lists no packages");
  const seen = new Map<string, string>();
  const out: Omit<Closure[number], "publishedAt">[] = [];
  for (const [key, e] of Object.entries(packages as Record<string, any>)) {
    if (key === "") continue;
    const at = key.lastIndexOf("node_modules/");
    const name = typeof e?.name === "string" ? e.name : at >= 0 ? key.slice(at + "node_modules/".length) : key;
    if (typeof e?.version !== "string" || e.version === "") throw new Refusal(`${name} has no version in package-lock.json`);
    if (typeof e.integrity !== "string" || !NPM_INTEGRITY.test(e.integrity)) {
      throw new Refusal(`${name}@${e.version} has a missing or malformed integrity in package-lock.json`);
    }
    const id = `${name}@${e.version}`;
    const had = seen.get(id);
    if (had !== undefined) {
      if (had !== e.integrity) throw new Refusal(`${id} has two different integrities in package-lock.json`);
      continue;
    }
    seen.set(id, e.integrity);
    out.push({ name, version: e.version, integrity: e.integrity });
  }
  return out.sort(byNameVersion);
}

/** What a floating record asks for: the range after `<name>@`, or `latest`. */
function npmWanted(dep: DepRecord): string {
  const prefix = `${dep.name}@`;
  return dep.spec.startsWith(prefix) ? dep.spec.slice(prefix.length) : "latest";
}

/**
 * Prefetches one npm record: pinned (its exact version) or floating (`latest`
 * or its range; npm picks the newest release published by the cutoff, and the
 * lockfile says which). Never throws: a failure unpins the record.
 */
export async function prefetchNpm(dep: DepRecord, ctx: PrefetchContext, opts: PrefetchOptions = {}): Promise<DepRecord> {
  try {
    return await inTmp(async (tmp) => {
      const name = dep.name!;
      const wanted = dep.version ?? npmWanted(dep);
      // A fixed root name: npm would otherwise write the temporary directory's
      // name into both lockfiles, and equal content would hash differently.
      const root = { name: NPM_ROOT_NAME, private: true, dependencies: { [name]: wanted } };
      fs.writeFileSync(path.join(tmp, "package.json"), `${JSON.stringify(root, null, 2)}\n`);
      // Isolated from the user's and the global npmrc (registry, scopes, tokens):
      // each points at an empty file (npm refuses one file for both), and the
      // registry is named explicitly.
      const userRc = path.join(tmp, "empty-user.npmrc");
      const globalRc = path.join(tmp, "empty-global.npmrc");
      fs.writeFileSync(userRc, "");
      fs.writeFileSync(globalRc, "");
      const args = ["install", "--prefix", tmp, "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=true", `--registry=${NPM_REGISTRY}`];
      const env: Record<string, string> = { npm_config_userconfig: userRc, npm_config_globalconfig: globalRc };
      if (ctx.allowYoungDeps) env.npm_config_min_release_age = "0";
      const limit = limitOf(ctx, opts);
      if (limit !== undefined) args.push(`--before=${limit.toISOString()}`);
      const res = ctx.run("npm", args, { cwd: tmp, env });
      if (res.status !== 0) {
        if (/\bETARGET\b/.test(`${res.stderr}\n${res.stdout}`)) {
          throw new Refusal(dep.version !== undefined ? youngReason(name, dep.version) : noOldRelease(name, wanted));
        }
        throw new Refusal(`npm install failed (exit ${res.status})`);
      }
      const lock = readJson(path.join(tmp, "package-lock.json"), "package-lock.json");
      const partial = npmClosure(lock);
      // The installed top-level version, from the lockfile: the one a floating record pins.
      const installed: unknown = lock.packages?.[`node_modules/${name}`]?.version;
      const version = dep.version ?? (typeof installed === "string" ? installed : undefined);
      if (version === undefined || installed !== version || !partial.some((c) => c.name === name && c.version === version)) {
        throw new Refusal(`npm installed a different version of ${name}`);
      }
      const names = [...new Set(partial.map((c) => c.name))];
      const packuments = new Map<string, any>();
      await mapLimit(names, FETCH_LIMIT, async (n) => {
        const url = `${NPM_REGISTRY}${n.replace("/", "%2f")}`;
        packuments.set(n, await fetchJson(ctx.fetch, url, n));
      });
      const closure: Closure = partial.map((c) => {
        const doc = packuments.get(c.name);
        const t = doc?.time?.[c.version];
        if (!validTime(t)) throw new Refusal(`the registry gives no publish time for ${c.name}@${c.version}`);
        // The gate is tied to the installed bytes: the lockfile's integrity must be the registry's.
        if (doc?.versions?.[c.version]?.dist?.integrity !== c.integrity) {
          throw new Refusal(`${c.name}@${c.version}: the lockfile integrity differs from the registry's`);
        }
        return { ...c, publishedAt: t };
      });
      const young = ageGate(closure, ctx);
      const entry = npmEntry(tmp, { ...dep, version });
      const artifact = publishCopy(tmp, entry);
      const out: DepRecord = { ...dep, status: "pinned", version, artifact, closure };
      if (young) out.ageOverride = true;
      return out;
    });
  } catch (err) {
    return unpin(dep, reasonOf(err));
  }
}

// ---------------------------------------------------------------- pypi

/**
 * The requirement line of a pypi record (detect accepts `==` and `@`):
 * `name[extras]==version` when it has a version, else `name[extras]` with the
 * floating record's specifiers (none for `@latest`).
 */
function requirementOf(dep: DepRecord): string {
  const m = /^[^[=@<>!~\s]*(\[[^\]]*\])?(.*)$/.exec(dep.spec);
  const extras = m?.[1] ?? "";
  if (dep.version !== undefined) return `${dep.name}${extras}==${dep.version}`;
  const rest = (m?.[2] ?? "").trim();
  return `${dep.name}${extras}${/^[<>=!~]/.test(rest) ? rest.replace(/ /g, "") : ""}`;
}

/** PEP 503 name normalization. */
const pypiName = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, "-");

function noWheel(name: string): Refusal {
  return new Refusal(`${name} has no wheel; strongsuit doesn't build packages at review`);
}

interface ReleaseFile {
  sha256: string;
  wheel: boolean;
  uploaded: string;
}

/** The files of a PyPI release, from its JSON (`urls`). */
function releaseFiles(meta: any): ReleaseFile[] {
  const urls: any[] = Array.isArray(meta?.urls) ? meta.urls : [];
  return urls.flatMap((u) =>
    typeof u?.digests?.sha256 === "string"
      ? [{ sha256: `sha256:${u.digests.sha256}`, wheel: u.packagetype === "bdist_wheel", uploaded: u.upload_time_iso_8601 }]
      : [],
  );
}

/** Packages and hashes from `uv pip compile --generate-hashes` output. */
function parseRequirements(text: string): Omit<Closure[number], "publishedAt">[] {
  const logical = text.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  const out: Omit<Closure[number], "publishedAt">[] = [];
  for (const raw of logical) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("--")) continue;
    const tokens = line.split(/\s+/);
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?==([^\s;]+)$/.exec(tokens[0]);
    if (!m) throw new Refusal(`the resolved requirement '${tokens[0]}' is not an exact version`);
    const hashes = tokens.filter((t) => t.startsWith("--hash=")).map((t) => t.slice("--hash=".length));
    if (hashes.length === 0) throw new Refusal(`${m[1]}@${m[2]} has no hash in the resolved requirements`);
    const bad = hashes.find((h) => !PYPI_HASH.test(h));
    if (bad !== undefined) throw new Refusal(`${m[1]}@${m[2]} has a malformed hash in the resolved requirements`);
    out.push({ name: m[1], version: m[2], integrity: [...new Set(hashes)].sort().join(",") });
  }
  if (out.length === 0) throw new Refusal("the resolved requirements are empty");
  return out.sort(byNameVersion);
}

/**
 * Prefetches one environment holding every pypi record of an owner (pinned or
 * floating; the first is the main package). A floating record is pinned to
 * the version uv chose under the cutoff. Returns the records with the shared
 * copy, plus a host record for the interpreter. Never throws: a failure
 * unpins every record.
 */
export async function prefetchPypi(deps: DepRecord[], ctx: PrefetchContext, opts: PrefetchOptions = {}): Promise<DepRecord[]> {
  const main = deps[0];
  try {
    return await inTmp(async (tmp) => {
      const python = ctx.findProgram("python3");
      if (python === undefined) throw new Refusal("no python3 found on PATH for the environment");
      const bin = main.bin ?? main.name!;
      if (bin.includes("/") || bin.includes("\\") || bin === "." || bin === "..") throw new Refusal("can't tell which program to run");
      const releases = new Map<string, Promise<unknown>>();
      const release = (name: string, version: string): Promise<unknown> => {
        const id = `${pypiName(name)}/${version}`;
        if (!releases.has(id)) {
          const p = fetchJson(ctx.fetch, `${PYPI_JSON}/${id}/json`, `${name}@${version}`);
          p.catch(() => {}); // Awaited by the caller; never an unhandled rejection.
          releases.set(id, p);
        }
        return releases.get(id)!;
      };
      // A requested package without a wheel is refused before anything runs.
      for (const d of deps) {
        if (d.version !== undefined && !releaseFiles(await release(d.name!, d.version)).some((f) => f.wheel)) throw noWheel(d.name!);
      }
      fs.writeFileSync(path.join(tmp, "requirements.in"), `${deps.map(requirementOf).join("\n")}\n`);
      // Relative paths with cwd = tmp keep the temporary name out of the files, so equal content hashes equal.
      // Wheels only (no build backend runs at review), no uv.toml or pyproject
      // config, the public index; UV_* and PIP_* are dropped by the runner.
      const isolated = ["--only-binary", ":all:", "--no-config", "--index-url", PYPI_INDEX];
      const compile = ["pip", "compile", "requirements.in", "--output-file", "requirements.txt", "--generate-hashes", "--no-header", "--python", python, ...isolated];
      const limit = limitOf(ctx, opts);
      if (limit !== undefined) compile.push(`--exclude-newer=${limit.toISOString()}`);
      const c = ctx.run("uv", compile, { cwd: tmp });
      if (c.status !== 0) {
        throw new Refusal(
          `the environment can't be resolved (uv pip compile exit ${c.status}); packages without a wheel are not built${ctx.allowYoungDeps ? "" : `, and packages published less than ${MIN_RELEASE_AGE_DAYS} days ago are left out unless you pass --allow-young-deps`}`,
        );
      }
      let reqText: string;
      try {
        reqText = fs.readFileSync(path.join(tmp, "requirements.txt"), "utf8");
      } catch {
        throw new Refusal("uv pip compile wrote no requirements.txt");
      }
      const partial = parseRequirements(reqText);
      // The version uv chose for each requested package: what a floating record pins.
      const versions = deps.map((d) => {
        if (d.version !== undefined) return d.version;
        const chosen = partial.find((p) => pypiName(p.name) === pypiName(d.name!))?.version;
        if (chosen === undefined) throw new Refusal(`uv resolved no version of ${d.name}`);
        return chosen;
      });
      const closure: Closure = await mapLimit(partial, FETCH_LIMIT, async (p) => {
        const files = releaseFiles(await release(p.name, p.version));
        // Every allowed hash must be a file of this release: the gate is tied to the installed bytes.
        const installed = p.integrity.split(",").map((h) => {
          const f = files.find((x) => x.sha256 === h);
          if (f === undefined) throw new Refusal(`${p.name}@${p.version}: the hash ${h} is not one of the registry's files`);
          return f;
        });
        if (!installed.some((f) => f.wheel)) throw noWheel(p.name);
        // A release's age is its newest installable file: a young wheel added to an old release counts as young.
        const times = installed.map((f) => f.uploaded).filter(validTime);
        if (times.length !== installed.length) throw new Refusal(`the registry gives no publish time for ${p.name}@${p.version}`);
        const latest = times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
        return { ...p, publishedAt: latest };
      });
      const young = ageGate(closure, ctx);
      const v = ctx.run("uv", ["venv", "venv", "--python", python, "--relocatable", "--no-config"], { cwd: tmp });
      if (v.status !== 0) throw new Refusal(`uv venv failed (exit ${v.status})`);
      // --link-mode=copy: hard links into uv's cache would make setReadOnlyModes chmod the cache.
      const install = ["pip", "install", "--python", "venv/bin/python", "--require-hashes", "--no-deps", ...isolated, "--link-mode=copy", "-r", "requirements.txt"];
      const i = ctx.run("uv", install, { cwd: tmp });
      if (i.status !== 0) throw new Refusal(`uv pip install failed (exit ${i.status})`);
      const entry = `venv/bin/${bin}`;
      if (!fs.lstatSync(path.join(tmp, entry), { throwIfNoEntry: false })?.isFile()) {
        throw new Refusal("can't tell which program to run");
      }
      const artifact = publishCopy(tmp, entry);
      const records = deps.map((d, i) => {
        const r: DepRecord = { ...d, status: "pinned", version: versions[i], artifact, closure };
        if (young) r.ageOverride = true;
        return r;
      });
      const interpreter: DepRecord = {
        key: `dep:${main.owner}:host:${python}`,
        owner: main.owner,
        kind: "host",
        spec: python,
        status: "pinned",
        resolvedPath: python,
        addedFor: main.key,
      };
      return [...records, interpreter];
    });
  } catch (err) {
    const reason = reasonOf(err);
    return deps.map((d) => unpin(d, reason));
  }
}
