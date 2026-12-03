import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const RETRY_MS = 25;
const UNREADABLE_STALE_MS = 200;
const DEFAULT_TIMEOUT_MS = 5000;

export interface FileLockOptions {
  /** How long to wait for the lock before throwing `LockTimeoutError`. Default 5000. */
  timeoutMs?: number;
  /** Whether a holder pid is still running. Default: `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean;
}

/** Thrown when the lock stays held past `timeoutMs`. */
export class LockTimeoutError extends Error {
  /** The pid named in the lock file, or null when it could not be read. */
  readonly holderPid: number | null;
  constructor(lockPath: string, holderPid: number | null) {
    super(`Timed out waiting for ${lockPath} (held by ${holderPid === null ? "an unknown process" : `pid ${holderPid}`})`);
    this.name = "LockTimeoutError";
    this.holderPid = holderPid;
  }
}

interface Holder {
  pid: number;
  nonce: string;
}

type ReadResult = { kind: "missing" } | { kind: "unreadable" } | { kind: "ok"; holder: Holder };

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleep(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readHolder(file: string): ReadResult {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable" };
  }
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object") {
      const { pid, nonce } = v as Record<string, unknown>;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof nonce === "string") {
        return { kind: "ok", holder: { pid, nonce } };
      }
    }
  } catch {
    // fall through
  }
  return { kind: "unreadable" };
}

function sameHolder(a: Holder, b: Holder): boolean {
  return a.pid === b.pid && a.nonce === b.nonce;
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function unlinkQuiet(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (errCode(err) !== "ENOENT") throw err;
  }
}

/**
 * Runs `fn` while holding `${target}.lock`, an exclusive lock shared across
 * processes. Synchronous: waiting sleeps the thread in 25 ms steps.
 *
 * The lock file is written in full to a private temp file and published with
 * `link()`, so it is never seen empty. A lock whose holder pid is dead (or
 * that stays unreadable for 200 ms) is moved aside and removed; if the moved
 * file turns out to belong to a live owner, it is put back.
 */
export function withFileLock<T>(target: string, fn: () => T, opts: FileLockOptions = {}): T {
  const lock = `${target}.lock`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const nonce = randomBytes(8).toString("hex");
  const tmp = `${lock}.${process.pid}.${nonce}`;
  const stale = `${lock}.stale.${nonce}`;
  const body = JSON.stringify({ pid: process.pid, nonce, at: new Date().toISOString() });

  const start = Date.now();
  let lastHolderPid: number | null = null;
  let unreadableSince: number | null = null;
  /** A live owner's lock we moved aside and could not put back yet. */
  let parked = false;

  const tryAcquire = (): boolean => {
    fs.writeFileSync(tmp, body, { flag: "wx" });
    try {
      fs.linkSync(tmp, lock);
      return true;
    } catch (err) {
      if (errCode(err) === "EEXIST") return false;
      throw err;
    } finally {
      unlinkQuiet(tmp);
    }
  };

  /** Puts a parked live lock back if the lock path is free; drops it once its owner is dead. */
  const restoreParked = (): void => {
    const r = readHolder(stale);
    if (r.kind === "missing") {
      parked = false;
      return;
    }
    if (r.kind === "ok" && !isAlive(r.holder.pid)) {
      unlinkQuiet(stale);
      parked = false;
      return;
    }
    try {
      fs.linkSync(stale, lock);
      unlinkQuiet(stale);
      parked = false;
    } catch (err) {
      // ENOENT: its owner released and removed the parked copy itself.
      if (errCode(err) === "ENOENT") parked = false;
      else if (errCode(err) !== "EEXIST") throw err;
    }
  };

  /**
   * Moves a stale lock aside, then re-reads it. If it still holds what we
   * judged stale, it is removed. If it now holds someone else (a live owner
   * that published between our read and the rename), it is parked and put
   * back as soon as the lock path is free.
   */
  const recover = (seen: Holder | null): void => {
    try {
      fs.renameSync(lock, stale);
    } catch (err) {
      if (errCode(err) === "ENOENT") return; // someone else moved it first
      throw err;
    }
    const r = readHolder(stale);
    const stillStale =
      r.kind === "missing" ||
      (seen === null ? r.kind === "unreadable" : r.kind === "ok" && sameHolder(r.holder, seen)) ||
      (r.kind === "ok" && !isAlive(r.holder.pid));
    if (stillStale) {
      unlinkQuiet(stale);
      return;
    }
    parked = true;
    restoreParked();
  };

  for (;;) {
    if (parked) restoreParked();
    if (!parked && tryAcquire()) break;

    if (Date.now() - start >= timeoutMs) {
      if (parked) restoreParked();
      throw new LockTimeoutError(lock, lastHolderPid);
    }

    const r = readHolder(lock);
    if (r.kind === "missing") {
      unreadableSince = null;
      continue; // released between our link and read: retry at once
    } else if (r.kind === "unreadable") {
      lastHolderPid = null;
      const now = Date.now();
      unreadableSince ??= now;
      if (!parked && now - unreadableSince >= UNREADABLE_STALE_MS) {
        recover(null);
        unreadableSince = null;
        continue;
      }
    } else {
      unreadableSince = null;
      lastHolderPid = r.holder.pid;
      if (!parked && !isAlive(r.holder.pid)) {
        recover(r.holder);
        continue;
      }
    }

    sleep(RETRY_MS);
  }

  try {
    return fn();
  } finally {
    releaseLock(lock, nonce);
  }
}

/**
 * Release step of `withFileLock`; exported for tests only.
 *
 * A contender recovering a stale lock may have moved our live lock to
 * `${lock}.stale.<its nonce>` and be about to link it back. So when the lock
 * path is not ours, our file is removed wherever it sits, and the pass is
 * repeated until neither the lock path nor any stale copy carries our nonce.
 * Each pass checks lock, stale copies, then lock again: a contender moves the
 * file lock -> stale (rename) and stale -> lock (link, then unlink), so a file
 * missed at one check is caught at the next.
 *
 * Known limit: with three or more contenders recovering one stale lock and a
 * long preemption, a pass can still miss a copy that was moved twice between
 * its checks. Callers then stall until LockTimeoutError while the owner
 * lives. Exclusion is unaffected.
 * @internal
 */
export function releaseLock(lock: string, nonce: string): void {
  const ours = (file: string): boolean => {
    const r = readHolder(file);
    return r.kind === "ok" && r.holder.nonce === nonce;
  };
  const clearLock = (): boolean => {
    if (!ours(lock)) return false;
    unlinkQuiet(lock);
    return true;
  };
  if (clearLock()) return;

  const dir = path.dirname(lock);
  const stalePrefix = `${path.basename(lock)}.stale.`;
  const clearStale = (): boolean => {
    let found = false;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (errCode(err) === "ENOENT") return false;
      throw err;
    }
    for (const name of names) {
      if (!name.startsWith(stalePrefix)) continue;
      const file = path.join(dir, name);
      if (ours(file)) {
        unlinkQuiet(file);
        found = true;
      }
    }
    return found;
  };
  for (;;) {
    const a = clearLock();
    const b = clearStale();
    const c = clearLock();
    if (!a && !b && !c) return;
  }
}
