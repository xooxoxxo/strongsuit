// Brings the saved usage index up to date with Claude Code's session logs,
// reading only what is new. One refresh runs at a time, across processes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withFileLock } from "../fslock.js";
import { userHome } from "../home.js";
import { allSessions, pidAlive } from "../launch/sessions.js";
import { appendEntry, compactIndex, loadIndex, removeLeftovers, usageDir, type LogEntry } from "./index-file.js";
import { readLog, type LogCounts } from "./parse.js";

const AT_ONCE = 4;

export interface RefreshOptions {
  /**
   * `read` of `total` logs are up to date (or were skipped as unreadable).
   * Throwing stops the refresh, which rejects with that error; the logs
   * already reported stay in the index.
   */
  onProgress(read: number, total: number): void;
}

export interface RefreshResult {
  complete: boolean;
  /** Another refresh is running; `readUsage` gives what is saved so far. */
  busy?: true;
}

interface LogFile {
  file: string;
  /** Relative to the `projects` dir, with `/`. */
  path: string;
  size: number;
  mtimeMs: number;
}

/** Every `*.jsonl` file under `root`; links are not followed. */
function logFiles(root: string): LogFile[] {
  const found: LogFile[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // Gone or unreadable.
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file, `${rel}${entry.name}/`);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const { size, mtimeMs } = fs.lstatSync(file);
          found.push({ file, path: rel + entry.name, size, mtimeMs });
        } catch {
          // Deleted since the listing.
        }
      }
    }
  };
  walk(root, "");
  return found;
}

/** The file name without `.jsonl`; for a subagent log, the dir above `subagents`. */
function sessionId(rel: string): string {
  const parts = rel.split("/");
  const sub = parts.indexOf("subagents");
  return sub > 0 ? parts[sub - 1]! : parts.at(-1)!.slice(0, -".jsonl".length);
}

function addCounts(old: LogCounts, more: LogCounts): LogCounts {
  const sum = structuredClone(old);
  for (const [key, days] of Object.entries(more)) {
    for (const [day, [uses, tokens]] of Object.entries(days)) {
      const cell = ((sum[key] ??= {})[day] ??= [0, 0]);
      cell[0] += uses;
      cell[1] += tokens;
    }
  }
  return sum;
}

/** Lock files this process holds: one with our pid that isn't here was left by a dead process. */
const held = new Set<string>();

/** Takes `<usage>/refresh.pid`; false when a process running since this boot has it. */
function takeLock(lock: string): boolean {
  return withFileLock(path.join(usageDir(), "guard"), () => {
    let pid = 0;
    let beforeBoot = false;
    try {
      pid = Number(fs.readFileSync(lock, "utf8"));
      // Written before this boot: whoever has the pid now is not the one that wrote it.
      beforeBoot = fs.statSync(lock).mtimeMs < Date.now() - os.uptime() * 1000;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (held.has(lock) || (!beforeBoot && Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid))) return false;
    fs.writeFileSync(lock, String(process.pid), { mode: 0o600 });
    held.add(lock);
    return true;
  });
}

async function scan(o: RefreshOptions): Promise<void> {
  removeLeftovers();
  const { entries, lines, torn } = loadIndex();
  let afterTorn = torn;
  if (lines - entries.size > lines / 2) {
    compactIndex(entries.values());
    afterTorn = false;
  }

  const config = process.env.CLAUDE_CONFIG_DIR || path.join(userHome(), ".claude");
  const logs = logFiles(path.join(config, "projects"));
  const changed = logs
    .filter((log) => {
      const old = entries.get(log.path);
      return !old || old.size !== log.size || old.mtimeMs !== log.mtimeMs;
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions = new Set(allSessions().flatMap((s) => [s.id, s.nativeId ?? s.id]));

  let read = logs.length - changed.length;
  let next = 0;
  let stopped = false;

  const readOne = async (log: LogFile): Promise<LogEntry | undefined> => {
    let old = entries.get(log.path);
    try {
      // Shorter than what was read: rewritten, so count it again from the start.
      if (old && fs.statSync(log.file).size < old.offset) old = undefined;
      const { state, counts } = await readLog(log.file, old ?? { offset: 0 });
      return {
        path: log.path,
        ...state,
        size: log.size,
        mtimeMs: log.mtimeMs,
        // Once in a suit, always: the session record may be gone by now.
        inSuits: entries.get(log.path)?.inSuits || sessions.has(sessionId(log.path)),
        counts: old ? addCounts(old.counts, counts) : counts,
      };
    } catch {
      return undefined; // Deleted mid-scan or unreadable: what is saved stays.
    }
  };

  const worker = async (): Promise<void> => {
    while (!stopped && next < changed.length) {
      const log = changed[next++]!;
      const entry = await readOne(log);
      if (stopped) return;
      try {
        // No await from here to the callback, so a stop lets no later log in.
        if (entry) {
          appendEntry(entry, afterTorn);
          afterTorn = false;
        }
        o.onProgress(++read, logs.length);
      } catch (err) {
        stopped = true;
        throw err;
      }
    }
  };

  if (read > 0) o.onProgress(read, logs.length);
  // All workers end before the caller lets go of the lock.
  const done = await Promise.allSettled(Array.from({ length: AT_ONCE }, worker));
  const failed = done.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

export async function refreshUsage(o: RefreshOptions): Promise<RefreshResult> {
  const dir = usageDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const lock = path.join(dir, "refresh.pid");
  if (!takeLock(lock)) return { complete: false, busy: true };
  try {
    await scan(o);
    return { complete: true };
  } finally {
    fs.rmSync(lock, { force: true });
    held.delete(lock);
  }
}
