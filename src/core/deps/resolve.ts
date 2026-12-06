/**
 * Dependency resolution (spec gap 9; owner decisions Q1, Q2, Q4).
 *
 * - npm and pypi packages are prefetched at review with their full
 *   dependency set, age-gated and published read-only (see prefetch.ts).
 *   Check mode (`reviewState`) never downloads: it reuses the lock's record
 *   after verifying its copy.
 * - oci images: the digest is the integrity; no prefetch, no age gate.
 * - host programs are approved by resolved path only (Q2). A program
 *   inside a suit tree has no record (D5): its tree hash covers it.
 *
 * D2: the lock pins. A `floating` package (no exact version in the
 * manifest) is resolved at its first review to the newest release at least
 * 5 days old and recorded `pinned`. A later review reuses the lock's record
 * for the same key (pinned or floating) while its copy verifies; `update`
 * re-resolves floating records instead. A copy that no longer verifies is
 * repaired: the same request is fetched again, limited to the recorded
 * top-level publish time plus one second. The same dependency set keeps the
 * record as it was; a different one replaces it and names the change
 * (CLOSURE_CHANGED), so the review asks again.
 *
 * Records that are neither `pinned` nor `floating` on input (unknown forms,
 * unpinned specs) pass through unchanged. Every failure unpins the record
 * with a reason.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { defaultStrongsuitCache, defaultStrongsuitHome, depsDir, libraryDir, strongsuitCache, strongsuitHome } from "../home.js";
import { expandHome, ownedForms, placeUnder } from "../owned-path.js";
import type { DepRecord } from "./detect.js";
import {
  checkCopy,
  prefetchNpm,
  prefetchPypi,
  unpin,
  type Fetcher,
  type PrefetchContext,
  type PrefetchOptions,
  type Runner,
} from "./prefetch.js";

export { INSTALL_SCRIPTS_NOTE, MIN_RELEASE_AGE_DAYS, type Fetcher, type Runner } from "./prefetch.js";

export interface DepResolveOptions {
  /** `prefetch` at review; `check` in reviewState (no downloads). */
  mode: "prefetch" | "check";
  /**
   * The lock's records, matched by `key`. Check mode reuses them; prefetch
   * mode reuses a package's record while its copy verifies, and repairs it
   * when it doesn't.
   */
  previous?: DepRecord[];
  /** --update: re-resolve floating records instead of reusing previous ones. */
  update?: boolean;
  /** Receives warnings (a failed --update that kept the recorded pin). */
  warn?: (message: string) => void;
  /** --allow-young-deps */
  allowYoungDeps?: boolean;
  now?: Date;
}

export interface IntegrityResolver {
  /** All records of one owner at once. Prefetch-added records come after the input ones. */
  resolve(deps: DepRecord[], opts: DepResolveOptions): Promise<DepRecord[]>;
}

const NOT_PREFETCHED = "not prefetched yet; run suit review";

/** The review detail of a repaired record whose dependency set differs from the recorded one. */
export const CLOSURE_CHANGED = "its dependency set changed when it was fetched again; review it";
const COPY_ID = /^[0-9a-f]{32}$/;

/**
 * The environment for a prefetch tool. Inherited `npm_*`, `UV_*` and `PIP_*`
 * variables are dropped (any case): they can point the tools at another
 * registry or index, or change what is installed. When strongsuit runs under
 * npm or npx, `npm_*` also carries the caller's project settings. `extra` is
 * laid over the rest (the prefetch's own npm config paths).
 */
export function toolEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(npm|uv|pip)_/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}

const spawnRunner: Runner = (bin, args, opts = {}) => {
  const r = spawnSync(bin, args, {
    cwd: opts.cwd,
    env: toolEnv(opts.env),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15 * 60 * 1000,
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** A registry that doesn't answer within 60 s fails closed (the record is unpinned). */
const netFetch: Fetcher = (url) => fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(60_000) });

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where programs are looked up: PATH, and on Windows the PATHEXT suffixes tried after the bare name. */
interface ProgramSearch {
  pathEnv: string;
  exts: string[];
}

/** PATHEXT's suffixes on win32 (cmd's default when unset); none elsewhere. */
export function programExts(platform: NodeJS.Platform, pathExt: string | undefined): string[] {
  if (platform !== "win32") return [];
  return (pathExt || ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => e.startsWith("."));
}

/**
 * A program: the command itself when it names a path (`~/` expanded), else
 * the first PATH hit. On Windows a bare name is also tried with each PATHEXT
 * suffix (`node` finds `node.exe`). `launch` is that path as found
 * (absolute, links not resolved); `real` is its realpath.
 */
function findProgram(spec: string, search: ProgramSearch): { launch: string; real: string } | undefined {
  const command = spec.startsWith("~/") ? expandHome(spec)! : spec;
  const names = [command, ...(path.extname(command) === "" ? search.exts.map((e) => `${command}${e}`) : [])];
  const candidates = /[\\/]/.test(command)
    ? names
    : search.pathEnv
        .split(path.delimiter)
        .filter((d) => d !== "" && path.isAbsolute(d))
        .flatMap((d) => names.map((n) => path.join(d, n)));
  for (const c of candidates) {
    if (isExecutableFile(c)) {
      try {
        return { launch: path.resolve(c), real: fs.realpathSync.native(c) };
      } catch {
        // Gone between the check and the realpath: keep looking.
      }
    }
  }
  return undefined;
}

export const OWNED_PROGRAM = "a program inside strongsuit's own files (its home or cache) must come from a suit tree";

/**
 * Q2: a host program is approved by realpath and launched by the path it was
 * found at. One inside the library, the cache (current or default) or the
 * strongsuit home is refused: a program inside a suit tree has no record at all (D5,
 * `detectDeps`), so one found there through PATH or a link is not the
 * tree's reviewed copy. The interpreter of a pypi environment (`addedFor`) is
 * only looked up again: it is never launched directly.
 */
function resolveHost(dep: DepRecord, search: ProgramSearch): DepRecord {
  const found = findProgram(dep.spec, search);
  if (found === undefined) return unpin(dep, "not found");
  const { launchPath: _l, ...rest } = dep;
  if (dep.addedFor !== undefined) return { ...rest, resolvedPath: found.real };
  let owned: string[];
  try {
    owned = ownedForms([libraryDir(), depsDir(), strongsuitCache(), defaultStrongsuitCache(), strongsuitHome(), defaultStrongsuitHome()]);
  } catch {
    return unpin(dep, "can't check whether the program is inside strongsuit's own files (its home or cache)");
  }
  if (placeUnder(owned, { abs: found.launch, real: found.real }) !== undefined) return unpin(dep, OWNED_PROGRAM);
  return { ...rest, launchPath: found.launch, resolvedPath: found.real };
}

type Closure = NonNullable<DepRecord["closure"]>;

/** A record a review resolves: pinned, or floating (resolved to a pin). */
const resolvable = (d: DepRecord): boolean => d.status === "pinned" || d.status === "floating";

/** PEP 503 name normalization (npm names are compared as they are). */
const pypiName = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, "-");

/** `name@version` lines added and removed between two dependency sets (an integrity change counts as both), or undefined when equal. */
function closureChange(before: Closure, after: Closure): DepRecord["closureChange"] {
  const id = (c: Closure[number]) => `${c.name}@${c.version} ${c.integrity}`;
  const had = new Set(before.map(id));
  const has = new Set(after.map(id));
  const added = after.filter((c) => !had.has(id(c))).map((c) => `${c.name}@${c.version}`);
  const removed = before.filter((c) => !has.has(id(c))).map((c) => `${c.name}@${c.version}`);
  return added.length + removed.length === 0 ? undefined : { added, removed };
}

/**
 * The newest publish time of the recorded top-level packages (`prev`, one
 * environment), as found in the recorded dependency set; the newest of the
 * whole set when one is not there.
 */
function topPublishedAt(prev: DepRecord[]): number | undefined {
  const closure = prev[0].closure!;
  // Nothing recorded to date the repair by: the caller fails closed.
  if (closure.length === 0) return undefined;
  const norm = (d: DepRecord, n: string) => (d.kind === "pypi" ? pypiName(n) : n);
  const times = prev.map((p) => closure.find((c) => norm(p, c.name) === norm(p, p.name!) && c.version === p.version)?.publishedAt);
  const all = times.every((t) => t !== undefined) ? (times as string[]) : closure.map((c) => c.publishedAt);
  return Math.max(...all.map((t) => Date.parse(t)));
}

/**
 * Prefetch mode for one environment's records (`group`: one npm record, or
 * every pypi record of an owner). `fetch` prefetches them, returning the
 * records then any added ones (the interpreter); `carried` gives the added
 * records of a reused environment.
 */
async function prefetchGroup(
  group: DepRecord[],
  previous: Map<string, DepRecord>,
  update: boolean,
  fetch: (deps: DepRecord[], opts: PrefetchOptions) => Promise<DepRecord[]>,
  carried: (prev: DepRecord[]) => DepRecord[],
  warn: (message: string) => void,
): Promise<DepRecord[]> {
  const found = group.map((d) => previous.get(d.key));
  const usable = found.every((p) => p !== undefined && p.status === "pinned" && p.artifact !== undefined && p.version !== undefined && p.closure !== undefined);
  if (!usable) return fetch(group, {});
  const prev = found as DepRecord[];
  const n = group.length;
  /** Fresh records that resolved to exactly the recorded ones keep the recorded records (with the new copy). */
  const settle = (fresh: DepRecord[]): DepRecord[] => {
    if (fresh.slice(0, n).some((r) => r.status !== "pinned")) return fresh;
    const change = closureChange(prev[0].closure!, fresh[0].closure!);
    if (change === undefined && fresh.slice(0, n).every((r, i) => r.version === prev[i].version)) {
      return [...prev.map((p, i) => ({ ...p, artifact: fresh[i].artifact! })), ...fresh.slice(n)];
    }
    return change === undefined ? fresh : [...fresh.slice(0, n).map((r) => ({ ...r, closureChange: change })), ...fresh.slice(n)];
  };
  if (update && group.some((d) => d.status === "floating")) {
    const fresh = await fetch(group, {});
    // Principle 7: --update is a convenience. When it fails, the recorded pin stays, if its copy still verifies.
    if (fresh.slice(0, n).some((r) => r.status !== "pinned") && verifyDepArtifact(prev[0]).ok) {
      for (const p of prev) if (p.floating === true) warn(`--update couldn't resolve ${p.kind} '${p.name}'; keeping the reviewed pin ${p.version}`);
      return [...prev, ...carried(prev)];
    }
    // A moved pin is a new resolution: no change list. The same pin is settled like a repair.
    return fresh.slice(0, n).every((r, i) => r.version === prev[i].version) ? settle(fresh) : fresh;
  }
  if (verifyDepArtifact(prev[0]).ok) return [...prev, ...carried(prev)];
  // Repair: the same request, limited to what was published when the recorded version was.
  const top = topPublishedAt(prev);
  if (top === undefined) return group.map((d) => unpin(d, "the lock records no dependency set for this package; its copy can't be repaired"));
  return settle(await fetch(group, { before: new Date(top + 1000) }));
}

/** Check mode for a package: the lock's record for the same key, if its copy verifies. */
function fromPrevious(dep: DepRecord, previous: Map<string, DepRecord>): DepRecord {
  const prev = previous.get(dep.key);
  if (prev === undefined || prev.status !== "pinned" || prev.artifact === undefined) return unpin(dep, NOT_PREFETCHED);
  const v = verifyDepArtifact(prev);
  return v.ok ? prev : unpin(dep, `dependency copy ${v.reason}`);
}

let defaultOverride: IntegrityResolver | null = null;

/**
 * Test seam (`runCli`): while set, `defaultResolver()` called without
 * options returns `r`, so a command run in-process never reaches the network
 * or the caller's PATH. `null` restores the real resolver.
 */
export function setDefaultResolver(r: IntegrityResolver | null): void {
  defaultOverride = r;
}

export function defaultResolver(
  opts: { run?: Runner; fetch?: Fetcher; pathEnv?: string; platform?: NodeJS.Platform; pathExt?: string } = {},
): IntegrityResolver {
  if (defaultOverride !== null && Object.keys(opts).length === 0) return defaultOverride;
  const run = opts.run ?? spawnRunner;
  const fetcher = opts.fetch ?? netFetch;
  return {
    async resolve(deps, o) {
      const pathEnv = opts.pathEnv ?? process.env.PATH ?? "";
      const search: ProgramSearch = { pathEnv, exts: programExts(opts.platform ?? process.platform, opts.pathExt ?? process.env.PATHEXT) };
      const ctx: PrefetchContext = {
        run,
        fetch: fetcher,
        now: o.now ?? new Date(),
        allowYoungDeps: o.allowYoungDeps === true,
        findProgram: (name) => findProgram(name, search)?.real,
      };
      const previous = new Map((o.previous ?? []).map((p) => [p.key, p]));
      const out: DepRecord[] = new Array(deps.length);
      const added: DepRecord[] = [];
      const addOnce = (r: DepRecord) => {
        if (!added.some((a) => a.key === r.key)) added.push(r);
      };
      const pypiGroups = new Map<string, number[]>();
      /** The added records (the interpreter) of a reused environment; a host record is looked up again. */
      const carried = (prev: DepRecord[]): DepRecord[] =>
        (o.previous ?? []).filter((p) => p.addedFor === prev[0].key).map((p) => (p.kind === "host" ? resolveHost(p, search) : p));
      const update = o.update === true;
      const warn = o.warn ?? (() => {});

      for (let i = 0; i < deps.length; i++) {
        const dep = deps[i];
        if (dep.kind === "pypi" && o.mode === "prefetch") {
          // One environment per owner: decided as a group below.
          const g = pypiGroups.get(dep.owner) ?? [];
          g.push(i);
          pypiGroups.set(dep.owner, g);
          continue;
        }
        if (!resolvable(dep)) {
          out[i] = dep;
          continue;
        }
        switch (dep.kind) {
          case "host":
            out[i] = resolveHost(dep, search);
            break;
          case "oci":
            out[i] = dep;
            break;
          case "npm":
          case "pypi":
            if (o.mode === "check") {
              out[i] = fromPrevious(dep, previous);
              // A carried-over host record (the interpreter) is looked up again: it must still be there.
              if (out[i] === previous.get(dep.key)) for (const p of carried([dep])) addOnce(p);
            } else {
              [out[i]] = await prefetchGroup([dep], previous, update, async (g, po) => [await prefetchNpm(g[0], ctx, po)], () => [], warn);
            }
            break;
        }
      }

      for (const idx of pypiGroups.values()) {
        const group = idx.map((i) => deps[i]);
        const blocker = group.find((d) => !resolvable(d));
        if (blocker !== undefined) {
          for (const i of idx) {
            out[i] = resolvable(deps[i])
              ? unpin(deps[i], `shares an environment with '${blocker.spec}', which is not pinned`)
              : deps[i];
          }
          continue;
        }
        const resolved = await prefetchGroup(group, previous, update, (g, po) => prefetchPypi(g, ctx, po), carried, warn);
        idx.forEach((i, k) => (out[i] = resolved[k]));
        for (const extra of resolved.slice(group.length)) addOnce(extra);
      }
      return [...out, ...added];
    },
  };
}

/**
 * Checks a prefetched copy against its record: `missing` when gone, `changed`
 * when its tree hash differs, `broken` when a recorded link (the venv's host
 * python) leads nowhere, so the copy can't start.
 */
export function verifyDepArtifact(dep: DepRecord): { ok: true } | { ok: false; reason: string } {
  const a = dep.artifact;
  if (a === undefined) return { ok: false, reason: "missing" };
  if (!COPY_ID.test(a.id) || a.treeHash.slice(0, 32) !== a.id) return { ok: false, reason: "changed" };
  const state = checkCopy(path.join(depsDir(), a.id), a.treeHash);
  return state === "ok" ? { ok: true } : { ok: false, reason: state };
}
