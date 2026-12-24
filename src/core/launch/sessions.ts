/**
 * Session records (plan Task 13): `<home>/sessions/<id>.json`, one per
 * launch, written atomically (a temp file, then rename). The session's own
 * dir, `<home>/sessions/<id>/` (mode 0700), sits beside it and holds the
 * per-invocation secret files.
 *
 * A record names the suit, the harness, the cwd and the compiled artifact;
 * `pid` is set while the launch runs (the launcher's from the first write,
 * then the harness's), so `prune` keeps that artifact. `pidStartedAt` goes with
 * the pid, so a later process that got the same number isn't taken for it.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { strongsuitHome } from "../home.js";
import { parseLayerSpec } from "../layers.js";
import { HARNESSES, type Harness } from "../manifest/types.js";

export interface SessionRecord {
  id: string;
  suit: string;
  harness: Harness;
  cwd: string;
  /** ISO 8601. */
  launchedAt: string;
  artifactKey: string;
  /** The harness's own session id, when it isn't `id` (Codex names its threads). */
  nativeId?: string;
  /** The hash of the suit the session started with. */
  suitRevision?: string;
  pid?: number;
  /** When process `pid` started, as `processStart` reads it. */
  pidStartedAt?: string;
}

/** A plain file name: no separator, no `..`, no leading dot. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function sessionsDir(): string {
  return path.join(strongsuitHome(), "sessions");
}

function checkId(id: string): void {
  if (!ID_RE.test(id)) throw new Error(`session id ${JSON.stringify(id)} isn't a plain name`);
}

/** The session's own dir, `<home>/sessions/<id>/`. */
export function sessionHome(id: string): string {
  checkId(id);
  return path.join(sessionsDir(), id);
}

/** `rec` as a SessionRecord when it has that shape (and its id is `id`), else undefined. */
function asRecord(rec: unknown, id: string): SessionRecord | undefined {
  if (rec === null || typeof rec !== "object" || Array.isArray(rec)) return undefined;
  const r = rec as Record<string, unknown>;
  const str = (k: string) => typeof r[k] === "string";
  if (r.id !== id || !str("suit") || !str("cwd") || !str("launchedAt") || !str("artifactKey")) return undefined;
  if (typeof r.harness !== "string" || !(HARNESSES as readonly string[]).includes(r.harness)) return undefined;
  const out: SessionRecord = {
    id,
    suit: r.suit as string,
    harness: r.harness as Harness,
    cwd: r.cwd as string,
    launchedAt: r.launchedAt as string,
    artifactKey: r.artifactKey as string,
  };
  if (typeof r.nativeId === "string" && ID_RE.test(r.nativeId)) out.nativeId = r.nativeId;
  if (typeof r.suitRevision === "string") out.suitRevision = r.suitRevision;
  if (r.pid !== undefined) {
    if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return undefined;
    out.pid = r.pid;
    if (typeof r.pidStartedAt === "string") out.pidStartedAt = r.pidStartedAt;
  }
  return out;
}

/** The record in `<id>.json`: undefined unless it is a regular file holding a well-formed record. */
function readRecord(id: string): SessionRecord | undefined {
  const file = path.join(sessionsDir(), `${id}.json`);
  try {
    if (!fs.lstatSync(file).isFile()) return undefined;
    return asRecord(JSON.parse(fs.readFileSync(file, "utf8")), id);
  } catch {
    return undefined;
  }
}

/** Writes (or replaces) `r`'s record atomically. The sessions dir is made 0700. */
export function recordSession(r: SessionRecord): void {
  checkId(r.id);
  fs.mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
  const rec: SessionRecord = { id: r.id, suit: r.suit, harness: r.harness, cwd: r.cwd, launchedAt: r.launchedAt, artifactKey: r.artifactKey };
  if (r.nativeId !== undefined) rec.nativeId = r.nativeId;
  if (r.suitRevision !== undefined) rec.suitRevision = r.suitRevision;
  if (r.pid !== undefined) {
    rec.pid = r.pid;
    if (r.pidStartedAt !== undefined) rec.pidStartedAt = r.pidStartedAt;
  }
  writeAtomic(r.id, JSON.stringify(rec, null, 2) + "\n");
}

function writeAtomic(id: string, text: string): void {
  const dir = sessionsDir();
  const tmp = path.join(dir, `.${id}.json.tmp-${randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, path.join(dir, `${id}.json`));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Removes `<id>.json` (a session that never ran); a missing one is fine. */
export function removeSessionRecord(id: string): void {
  checkId(id);
  fs.rmSync(path.join(sessionsDir(), `${id}.json`), { force: true });
}

/** Whether process `pid` runs (EPERM: it runs, as another user). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What `ps` prints for one column of process `pid`; undefined when there is no `ps` or no such process. */
function ps(column: "lstart" | "comm", pid: number): string | undefined {
  try {
    const text = execFileSync("ps", ["-o", `${column}=`, "-p", String(pid)], {
      // UTC: the start text must not change when the reader's time zone does.
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

/** When process `pid` started, as `ps` says it. */
export function processStart(pid: number): string | undefined {
  return ps("lstart", pid);
}

/**
 * Whether `r`'s process still runs: its pid is alive and started when the
 * record says. A record without a start time counts only when the process is
 * named after the harness.
 */
export function sessionRunning(r: SessionRecord): boolean {
  if (r.pid === undefined || !pidAlive(r.pid)) return false;
  if (r.pidStartedAt !== undefined) return processStart(r.pid) === r.pidStartedAt;
  const comm = ps("comm", r.pid);
  return comm !== undefined && path.basename(comm) === r.harness;
}

/** The suit names in `r`'s spec (`a+b` is two); a spec that doesn't parse is one name. */
export function sessionSuits(r: SessionRecord): string[] {
  try {
    return parseLayerSpec(r.suit);
  } catch {
    return [r.suit];
  }
}

/**
 * Renames suit `from` to `to` in every record's spec, keeping the rest of each
 * file. Returns the undo; a failed write undoes the earlier ones and throws.
 */
export function renameSuitInSessions(from: string, to: string): () => void {
  const done: { id: string; text: string }[] = [];
  const undo = (): void => {
    for (const { id, text } of done) writeAtomic(id, text);
  };
  try {
    for (const r of allSessions()) {
      const names = sessionSuits(r);
      if (!names.includes(from)) continue;
      const text = fs.readFileSync(path.join(sessionsDir(), `${r.id}.json`), "utf8");
      const suit = names.map((n) => (n === from ? to : n)).join("+");
      writeAtomic(r.id, JSON.stringify({ ...(JSON.parse(text) as object), suit }, null, 2) + "\n");
      done.push({ id: r.id, text });
    }
  } catch (err) {
    undo();
    throw err;
  }
  return undo;
}

export function sessionById(id: string): SessionRecord | undefined {
  return ID_RE.test(id) ? readRecord(id) : undefined;
}

/** Every well-formed record; others are skipped. */
export function allSessions(): SessionRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
  const out: SessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!ID_RE.test(id)) continue;
    const r = readRecord(id);
    if (r !== undefined) out.push(r);
  }
  return out;
}

/** Latest launch first, ties by id. */
export function newestFirst(a: SessionRecord, b: SessionRecord): number {
  if (a.launchedAt !== b.launchedAt) return a.launchedAt < b.launchedAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The sessions launched in `cwd`, latest first (ties by id). */
export function sessionsFor(cwd: string): SessionRecord[] {
  const at = path.resolve(cwd);
  return allSessions()
    .filter((r) => r.cwd === at)
    .sort(newestFirst);
}

export function latestSessionFor(cwd: string): SessionRecord | undefined {
  return sessionsFor(cwd)[0];
}
