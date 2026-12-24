// The saved usage index, `<home>/usage/logs.jsonl`: one line per log, the
// newest line for a path wins. It holds item names and counts, no log text.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { strongsuitHome } from "../home.js";
import type { LogCounts, LogState } from "./parse.js";

export interface LogEntry extends LogState {
  /** Relative to the `projects` dir, with `/`. */
  path: string;
  /** Size and time of the log when it was read. */
  size: number;
  mtimeMs: number;
  /** Whether the log's session was launched by `suit`. */
  inSuits: boolean;
  counts: LogCounts;
}

export interface UsageIndex {
  logs: Pick<LogEntry, "path" | "counts" | "inSuits">[];
  /** Logs indexed. */
  total: number;
  /** ISO 8601; null before the first write. */
  updatedAt: string | null;
}

export function usageDir(): string {
  return path.join(strongsuitHome(), "usage");
}

function indexPath(): string {
  return path.join(usageDir(), "logs.jsonl");
}

function asEntry(line: string): LogEntry | undefined {
  try {
    const e = JSON.parse(line) as Partial<LogEntry> | null;
    const ok =
      typeof e?.path === "string" &&
      typeof e.offset === "number" &&
      typeof e.size === "number" &&
      typeof e.mtimeMs === "number" &&
      typeof e.counts === "object" &&
      e.counts !== null;
    return ok ? (e as LogEntry) : undefined;
  } catch {
    return undefined; // A torn or damaged line.
  }
}

export interface LoadedIndex {
  /** The newest entry for each path. */
  entries: Map<string, LogEntry>;
  /** Lines in the file, stale and damaged ones included. */
  lines: number;
  /** The last line has no newline. */
  torn: boolean;
}

export function loadIndex(): LoadedIndex {
  let text = "";
  try {
    text = fs.readFileSync(indexPath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const lines = text.split("\n");
  const torn = lines.at(-1) !== "";
  if (!torn) lines.pop();
  const entries = new Map<string, LogEntry>();
  for (const line of lines) {
    const entry = asEntry(line);
    if (entry) entries.set(entry.path, entry);
  }
  return { entries, lines: lines.length, torn };
}

/** Appends one entry; `afterTorn` first ends the unfinished line before it. */
export function appendEntry(entry: LogEntry, afterTorn: boolean): void {
  fs.appendFileSync(indexPath(), `${afterTorn ? "\n" : ""}${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/** Removes the temporary files a killed `compactIndex` left. Only for the holder of the refresh lock. */
export function removeLeftovers(): void {
  for (const name of fs.readdirSync(usageDir())) {
    if (name.startsWith("logs.jsonl.tmp-")) fs.rmSync(path.join(usageDir(), name), { force: true });
  }
}

/** Rewrites the index with one line per path. */
export function compactIndex(entries: Iterable<LogEntry>): void {
  const tmp = `${indexPath()}.tmp-${randomBytes(4).toString("hex")}`;
  let body = "";
  for (const entry of entries) body += `${JSON.stringify(entry)}\n`;
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, indexPath());
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export function readUsage(): UsageIndex {
  let updatedAt: string | null = null;
  try {
    updatedAt = fs.statSync(indexPath()).mtime.toISOString();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const logs = [...loadIndex().entries.values()].map(({ path, counts, inSuits }) => ({ path, counts, inSuits }));
  return { logs, total: logs.length, updatedAt };
}
