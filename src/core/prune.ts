/**
 * `pruneCache` (D7): removes compiled artifacts and dependency copies nothing
 * needs any more, from the cache only.
 *
 * - The whole run holds `<cache>/prune.lock`, so two prunes never both delete.
 * - References are read under the lock file's own lock. An unreadable lock
 *   refuses the run: nothing is removed (principle 5).
 * - `deps/<id>` stays while any lock entry references it, or while any
 *   staging dir under the home is younger than one day (an unpublished
 *   review may need the copy it just fetched).
 * - `artifacts/<key>` stays while its `lastUsed` (`index.json`, outside every
 *   artifact; the entry's mtime without one) is within `olderThanDays`, or
 *   while a session record with a live pid names it. Each removal holds the
 *   entry's compile lock and re-checks the index, so a compile that just
 *   reused it wins.
 * - Leftover `.tmp-*` (compile, prefetch) and `.bad-*` (compile's moved-aside
 *   entries) dirs in `artifacts/` and `deps/` go once they are a day old.
 * - Only real directories directly under `artifacts/` and `deps/` with a name
 *   the cache gives are removed; a link is never followed, and nothing else
 *   is touched. A cache inside the home's `suits`, `library` or `snapshots`
 *   (or holding one of them) is refused with a throw.
 */

import fs from "node:fs";
import path from "node:path";
import { cacheIndexPath, dropFromIndex, readCacheIndex } from "./compile.js";
import { withFileLock } from "./fslock.js";
import { cacheDir, depsDir, libraryDir, lockFilePath, snapshotsDir, stagingDir, strongsuitCache, strongsuitHome, suitsDir } from "./home.js";
import { readLockV2 } from "./lock.js";
import { ownedForms, within } from "./owned-path.js";
import { makeWritableRecursive } from "./publish.js";

export interface PruneReport {
  /** Paths relative to the cache (`artifacts/<key>`, `deps/<id>`): removed, or with `dryRun` what would be. */
  removed: string[];
  /** Artifacts and dependency copies kept. */
  kept: number;
  bytesFreed: number;
  /** Why nothing was pruned. */
  refused?: string;
}

export interface PruneOptions {
  dryRun?: boolean;
  now?: Date;
  /** Default 7. */
  olderThanDays?: number;
  /** How long to wait for each lock (prune's, the lock file's, an entry's). Default `withFileLock`'s. */
  timeoutMs?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_OLDER_THAN_DAYS = 7;
const KEY_RE = /^[0-9a-f]{64}$/;
const DEP_ID_RE = /^[0-9a-f]{32}$/;
/** What `fs.mkdtempSync(".tmp-")` and compile's `moveAside` (`.bad-<hex>`) create. */
const LEFTOVER_RE = /^(?:\.tmp-[A-Za-z0-9]+|\.bad-[0-9a-f]+)$/;
export const LOCK_UNREADABLE = "the lock is unreadable; nothing pruned";

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it runs, as another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The artifact keys named by session records (`<home>/sessions/*.json`,
 * `{ artifactKey, pid }`, written by the launcher) whose pid is alive. A
 * record that isn't a regular file or doesn't parse names nothing.
 */
export function liveSessionArtifacts(): Set<string> {
  const dir = path.join(strongsuitHome(), "sessions");
  const out = new Set<string>();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return out;
    throw err;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    if (!lstatOrNull(file)?.isFile()) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    if (rec === null || typeof rec !== "object") continue;
    const { artifactKey, pid } = rec as Record<string, unknown>;
    if (typeof artifactKey !== "string" || !KEY_RE.test(artifactKey)) continue;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) continue;
    if (alive(pid)) out.add(artifactKey);
  }
  return out;
}

/** Throws when the cache is inside the home's suits, library or snapshots, or one of them is inside what prune removes from. */
function refuseOverlap(cache: string): void {
  const cacheForms = ownedForms([cache]);
  const prunedForms = ownedForms([cacheDir(), depsDir()]);
  for (const dir of [suitsDir(), libraryDir(), snapshotsDir()]) {
    const forms = ownedForms([dir]);
    const overlap = forms.some((d) => cacheForms.some((c) => within(d, c)) || prunedForms.some((c) => within(c, d)));
    if (overlap) throw new Error(`refusing to prune: the cache ${cache} is inside ${dir}, or holds it where prune removes`);
  }
}

/** A real directory of the cache, or null when it doesn't exist. Throws on a link or anything else. */
function cacheSubdir(dir: string): string | null {
  const st = lstatOrNull(dir);
  if (st === null) return null;
  if (!st.isDirectory()) throw new Error(`refusing to prune: ${dir} is a link or not a directory`);
  return dir;
}

/** The real directories directly in `dir` whose name matches `re`; links and anything else are left alone. */
function candidates(dir: string | null, re: RegExp): string[] {
  if (dir === null) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => re.test(n) && lstatOrNull(path.join(dir, n))?.isDirectory() === true)
    .sort();
}

/** Bytes under `p`, by lstat: links count as themselves, never followed. */
function sizeOf(p: string): number {
  const st = lstatOrNull(p);
  if (st === null) return 0;
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const name of fs.readdirSync(p)) n += sizeOf(path.join(p, name));
  return n;
}

function remove(p: string): void {
  makeWritableRecursive(p);
  fs.rmSync(p, { recursive: true, force: true });
}

/** Whether any staging dir under the home was modified less than one day before `now`. */
function reviewInFlight(now: number): boolean {
  const dir = stagingDir();
  if (lstatOrNull(dir)?.isDirectory() !== true) return false;
  return fs.readdirSync(dir).some((n) => {
    const st = lstatOrNull(path.join(dir, n));
    return st !== null && now - st.mtimeMs < DAY_MS;
  });
}

/** The dependency copy ids the lock references, or null when the lock is unreadable. */
function referencedCopies(): Set<string> | null {
  const read = readLockV2();
  if (read.state === "unreadable") return null;
  const ids = new Set<string>();
  if (read.state === "ok") {
    for (const entry of Object.values(read.lock.suits)) for (const d of entry.deps) if (d.artifact !== undefined) ids.add(d.artifact.id);
  }
  return ids;
}

/**
 * Removes what nothing needs from the cache (see the module comment). With
 * `dryRun`, reports the same without removing anything.
 */
export function pruneCache(opts: PruneOptions = {}): PruneReport {
  const now = (opts.now ?? new Date()).getTime();
  const maxAge = (opts.olderThanDays ?? DEFAULT_OLDER_THAN_DAYS) * DAY_MS;
  const lockOpts = opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs };
  const dryRun = opts.dryRun === true;
  const cache = strongsuitCache();
  refuseOverlap(cache);
  fs.mkdirSync(cache, { recursive: true });

  return withFileLock(
    path.join(cache, "prune"),
    () => {
      const artifacts = cacheSubdir(cacheDir());
      const deps = cacheSubdir(depsDir());
      const report: PruneReport = { removed: [], kept: 0, bytesFreed: 0 };

      // 1. References, under the lock file's own lock; dependency copies go
      // while it is held, so no review commits a reference to one meanwhile.
      const lockFile = lockFilePath();
      const pruneDeps = (): boolean => {
        const refs = referencedCopies();
        if (refs === null) return false;
        const inFlight = reviewInFlight(now);
        for (const id of candidates(deps, DEP_ID_RE)) {
          if (inFlight || refs.has(id)) {
            report.kept++;
            continue;
          }
          const p = path.join(deps!, id);
          report.bytesFreed += sizeOf(p);
          if (!dryRun) remove(p);
          report.removed.push(`deps/${id}`);
        }
        return true;
      };
      const ok = lstatOrNull(path.dirname(lockFile))?.isDirectory() === true ? withFileLock(lockFile, pruneDeps, lockOpts) : pruneDeps();
      if (!ok) return { removed: [], kept: 0, bytesFreed: 0, refused: LOCK_UNREADABLE };

      // 2. Artifacts: not used within maxAge and named by no live session.
      const live = liveSessionArtifacts();
      const lastUsed = (key: string): number => {
        const at = Date.parse(readCacheIndex()[key]?.lastUsed ?? "");
        return Number.isNaN(at) ? (lstatOrNull(path.join(artifacts!, key))?.mtimeMs ?? now) : at;
      };
      const stale = (key: string): boolean => !live.has(key) && now - lastUsed(key) >= maxAge;
      const gone: string[] = [];
      for (const key of candidates(artifacts, KEY_RE)) {
        const p = path.join(artifacts!, key);
        // The entry's compile lock: a compile reusing it right now refreshes lastUsed first.
        const removed = stale(key)
          ? withFileLock(
              p,
              () => {
                if (!stale(key) || lstatOrNull(p)?.isDirectory() !== true) return false;
                report.bytesFreed += sizeOf(p);
                if (!dryRun) remove(p);
                return true;
              },
              lockOpts,
            )
          : false;
        if (removed) {
          gone.push(key);
          report.removed.push(`artifacts/${key}`);
        } else {
          report.kept++;
        }
      }
      if (!dryRun && fs.existsSync(cacheIndexPath())) dropFromIndex(gone);

      // 3. Leftover temp and moved-aside dirs, a day old (a younger one may still be in use).
      for (const [label, dir] of [["artifacts", artifacts], ["deps", deps]] as const) {
        for (const name of candidates(dir, LEFTOVER_RE)) {
          const p = path.join(dir!, name);
          const st = lstatOrNull(p);
          if (st === null || !st.isDirectory() || now - st.mtimeMs < DAY_MS) continue;
          report.bytesFreed += sizeOf(p);
          if (!dryRun) remove(p);
          report.removed.push(`${label}/${name}`);
        }
      }
      return report;
    },
    lockOpts,
  );
}
