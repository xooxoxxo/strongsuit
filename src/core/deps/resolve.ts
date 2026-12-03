/**
 * Dependency resolution (spec gap 9; owner decisions Q1, Q2, Q4).
 *
 * - npm and pypi packages are prefetched at review with their full
 *   dependency set, age-gated and published read-only (see prefetch.ts).
 *   Check mode (`reviewState`) never downloads: it reuses the lock's record
 *   after verifying its copy.
 * - oci images: the digest is the integrity; no prefetch, no age gate.
 * - host programs are approved by resolved path only (Q2).
 * - scripts outside the suit tree are content-hashed; inside, the
 *   component's tree hash covers them (Q2).
 *
 * Records that are not `pinned` on input (unknown forms, unpinned specs)
 * pass through unchanged. Every failure unpins the record with a reason.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "../hash.js";
import { defaultStrongsuitHome, depsDir, libraryDir, strongsuitHome } from "../home.js";
import { ownedForms, placeUnder, segmentsBelow, within } from "../owned-path.js";
import type { DepRecord } from "./detect.js";
import { checkCopy, prefetchNpm, prefetchPypi, unpin, type Fetcher, type PrefetchContext, type Runner } from "./prefetch.js";

export { INSTALL_SCRIPTS_NOTE, MIN_RELEASE_AGE_DAYS, type Fetcher, type Runner } from "./prefetch.js";

export interface DepResolveOptions {
  /** `prefetch` at review; `check` in reviewState (no downloads). */
  mode: "prefetch" | "check";
  /** The lock's records for this owner, matched by `key` (check mode). */
  previous?: DepRecord[];
  /** --allow-young-deps */
  allowYoungDeps?: boolean;
  now?: Date;
  /** Component key → live library root, to recognise in-tree scripts. */
  suitRoots: Record<string, string>;
}

export interface IntegrityResolver {
  /** All records of one owner at once. Prefetch-added records come after the input ones. */
  resolve(deps: DepRecord[], opts: DepResolveOptions): Promise<DepRecord[]>;
}

const NOT_PREFETCHED = "not prefetched yet; run suit review";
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
function programExts(platform: NodeJS.Platform, pathExt: string | undefined): string[] {
  if (platform !== "win32") return [];
  return (pathExt || ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => e.startsWith("."));
}

/**
 * A program: the command itself when it names a path, else the first PATH
 * hit. On Windows a bare name is also tried with each PATHEXT suffix
 * (`node` finds `node.exe`). `launch` is that path as found (absolute,
 * links not resolved); `real` is its realpath.
 */
function findProgram(command: string, search: ProgramSearch): { launch: string; real: string } | undefined {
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

export const OWNED_PROGRAM = "a program inside strongsuit's home must come from a suit tree";

/**
 * `<key>/<path>` when `real` is inside one of the suit's component roots
 * (both sides real paths, compared without case on darwin and win32; the
 * deepest root wins), else undefined.
 */
function inTreeOf(real: string, suitRoots: Record<string, string>): string | undefined {
  const roots = Object.entries(suitRoots)
    .flatMap(([key, root]) => {
      try {
        return [[key, fs.realpathSync.native(root)] as const];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b[1].length - a[1].length);
  for (const [key, root] of roots) {
    if (!within(root, real)) continue;
    const segs = segmentsBelow(root, real);
    return `${key}/${segs.length === 0 ? path.basename(real) : segs.join("/")}`;
  }
  return undefined;
}

/**
 * Q2: a host program (and a script, `resolveScript`) is approved by realpath and launched by the path it was
 * found at. One that lands inside a suit tree is an in-tree script instead
 * (covered by the tree hash, run from the artifact); one inside the library,
 * the dependency store or the strongsuit home but outside the suit's trees is
 * refused. The interpreter of a pypi environment (`addedFor`) is only looked
 * up again: it is never launched directly.
 */
function resolveHost(dep: DepRecord, search: ProgramSearch, suitRoots: Record<string, string>): DepRecord {
  const found = findProgram(dep.spec, search);
  if (found === undefined) return unpin(dep, "not found");
  const { contentSha256: _h, inTree: _t, launchPath: _l, ...rest } = dep;
  if (dep.addedFor !== undefined) return { ...rest, resolvedPath: found.real };
  const inTree = inTreeOf(found.real, suitRoots);
  if (inTree !== undefined) {
    return { ...rest, key: `dep:${dep.owner}:script:${dep.spec}`, kind: "script", resolvedPath: found.real, inTree };
  }
  let owned: string[];
  try {
    owned = ownedForms([libraryDir(), depsDir(), strongsuitHome(), defaultStrongsuitHome()]);
  } catch {
    return unpin(dep, "can't check whether the program is inside strongsuit's home");
  }
  if (placeUnder(owned, { abs: found.launch, real: found.real }) !== undefined) return unpin(dep, OWNED_PROGRAM);
  return { ...rest, launchPath: found.launch, resolvedPath: found.real };
}

function resolveScript(dep: DepRecord, suitRoots: Record<string, string>): DepRecord {
  let real: string;
  try {
    // native, like the suit roots in inTreeOf: on Windows the JS realpath keeps
    // 8.3 short names (RUNNER~1), so the two forms would never compare equal.
    real = fs.realpathSync.native(dep.spec);
  } catch {
    return unpin(dep, "not found");
  }
  if (!fs.statSync(real).isFile()) return unpin(dep, "not a file");
  const { contentSha256: _h, inTree: _t, ...rest } = dep;
  const inTree = inTreeOf(real, suitRoots);
  if (inTree !== undefined) return { ...rest, resolvedPath: real, inTree };
  // The same rule as a host program: inside strongsuit's home only from a suit tree.
  let owned: string[];
  try {
    owned = ownedForms([libraryDir(), depsDir(), strongsuitHome(), defaultStrongsuitHome()]);
  } catch {
    return unpin(dep, "can't check whether the script is inside strongsuit's home");
  }
  if (placeUnder(owned, { abs: path.resolve(dep.spec), real }) !== undefined) return unpin(dep, OWNED_PROGRAM);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(real);
  } catch {
    return unpin(dep, "can't be read");
  }
  return { ...rest, resolvedPath: real, contentSha256: sha256Hex(bytes) };
}

/** Check mode for a package: the lock's record for the same key, if its copy verifies. */
function fromPrevious(dep: DepRecord, previous: Map<string, DepRecord>): DepRecord {
  const prev = previous.get(dep.key);
  if (prev === undefined || prev.status !== "pinned" || prev.artifact === undefined) return unpin(dep, NOT_PREFETCHED);
  const v = verifyDepArtifact(prev);
  return v.ok ? prev : unpin(dep, `dependency copy ${v.reason}`);
}

export function defaultResolver(
  opts: { run?: Runner; fetch?: Fetcher; pathEnv?: string; platform?: NodeJS.Platform; pathExt?: string } = {},
): IntegrityResolver {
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

      for (let i = 0; i < deps.length; i++) {
        const dep = deps[i];
        if (dep.kind === "pypi" && o.mode === "prefetch") {
          // One environment per owner: decided as a group below.
          const g = pypiGroups.get(dep.owner) ?? [];
          g.push(i);
          pypiGroups.set(dep.owner, g);
          continue;
        }
        if (dep.status !== "pinned") {
          out[i] = dep;
          continue;
        }
        switch (dep.kind) {
          case "host":
            out[i] = resolveHost(dep, search, o.suitRoots);
            break;
          case "script":
            out[i] = resolveScript(dep, o.suitRoots);
            break;
          case "oci":
            out[i] = dep;
            break;
          case "npm":
          case "pypi":
            if (o.mode === "check") {
              out[i] = fromPrevious(dep, previous);
              if (out[i] === previous.get(dep.key)) {
                // A carried-over host record (the interpreter) is looked up again: it must still be there.
                for (const p of o.previous ?? []) if (p.addedFor === dep.key) addOnce(p.kind === "host" ? resolveHost(p, search, o.suitRoots) : p);
              }
            } else {
              out[i] = await prefetchNpm(dep, ctx);
            }
            break;
        }
      }

      for (const idx of pypiGroups.values()) {
        const group = idx.map((i) => deps[i]);
        const blocker = group.find((d) => d.status !== "pinned");
        if (blocker !== undefined) {
          for (const i of idx) {
            out[i] = deps[i].status === "pinned"
              ? unpin(deps[i], `shares an environment with '${blocker.spec}', which is not pinned`)
              : deps[i];
          }
          continue;
        }
        const resolved = await prefetchPypi(group, ctx);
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
