/**
 * Session records (plan Task 13): `<home>/sessions/<id>.json`, one per
 * launch, written atomically (a temp file, then rename). The session's own
 * dir, `<home>/sessions/<id>/` (mode 0700), sits beside it and holds the
 * per-invocation secret files.
 *
 * A record names the suit, the harness, the cwd and the compiled artifact;
 * `pid` is set while the launch runs (the launcher's from the first write,
 * then the harness's), so `prune` keeps that artifact.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { strongsuitHome } from "../home.js";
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
  const dir = sessionsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rec: SessionRecord = { id: r.id, suit: r.suit, harness: r.harness, cwd: r.cwd, launchedAt: r.launchedAt, artifactKey: r.artifactKey };
  if (r.nativeId !== undefined) rec.nativeId = r.nativeId;
  if (r.suitRevision !== undefined) rec.suitRevision = r.suitRevision;
  if (r.pid !== undefined) rec.pid = r.pid;
  const tmp = path.join(dir, `.${r.id}.json.tmp-${randomBytes(4).toString("hex")}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, path.join(dir, `${r.id}.json`));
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

/** The sessions launched in `cwd`, latest first (ties by id). */
export function sessionsFor(cwd: string): SessionRecord[] {
  const at = path.resolve(cwd);
  return allSessions()
    .filter((r) => r.cwd === at)
    .sort((a, b) => (a.launchedAt !== b.launchedAt ? (a.launchedAt < b.launchedAt ? 1 : -1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function latestSessionFor(cwd: string): SessionRecord | undefined {
  return sessionsFor(cwd)[0];
}
