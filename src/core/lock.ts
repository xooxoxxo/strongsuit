/**
 * Lock v2: `<home>/suit.lock` records, per suit, what was reviewed and
 * approved (pinned items, dependencies, snapshot).
 *
 * - Hashes only (D7): a pinned item holds its hash, never the approved text.
 *   The previous detail comes from the previous snapshot (`planOfSnapshot`).
 *   A `detail` a milestone 1 lock still stores is dropped on read.
 * - A lock that fails to parse or validate is `unreadable`, never an empty
 *   valid lock, and nothing here overwrites it (principle 5).
 * - Each suit entry is replaced whole, under `withFileLock`, with a
 *   compare-and-set on its revision; the file is written atomically
 *   (temp file + rename).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DepKind, DepRecord } from "./deps/detect.js";
import { withFileLock } from "./fslock.js";
import { lockFilePath } from "./home.js";
import { checkName } from "./manifest/types.js";
import type { Via } from "./review/decide.js";
import type { SnapshotRef } from "./snapshot-types.js";

export type { SnapshotRef } from "./snapshot-types.js";

export type Origin =
  | { kind: "local"; createdBy: "suit new" | "migrate" }
  | { kind: "remote"; source: string; ref?: string; commit?: string }
  | { kind: "unknown" };

export interface PinnedItem {
  hash: string;
  restriction: boolean;
  approvedAt: string;
  via: Via;
  /** Set when the answer came from an app (`suit review --answer`). */
  from?: "app";
}

export interface SuitLock {
  revision: number;
  origin: Origin;
  /** 64 hex; `""` only in the pre-review entry `recordLocalOrigin`/`recordRemoteOrigin` writes (C7). */
  sourceManifestHash: string;
  items: Record<string, PinnedItem>;
  deps: DepRecord[];
  inactive: { key: string; reason: string }[];
  snapshot?: SnapshotRef;
}

export interface LockFileV2 {
  version: 2;
  suits: Record<string, SuitLock>;
}

export type LockRead = { state: "ok"; lock: LockFileV2 } | { state: "missing" } | { state: "unreadable"; error: string };

/** The lock file can't be parsed or fails validation; it is left untouched. */
export class LockUnreadableError extends Error {
  readonly file: string;
  constructor(file: string, reason: string) {
    super(`${file} is unreadable (${reason}); it is left untouched: fix or move it first`);
    this.name = "LockUnreadableError";
    this.file = file;
  }
}

/** Another writer changed the suit's entry since `expected` was read. */
export class LockConflictError extends Error {
  readonly suit: string;
  readonly expected: number | null;
  readonly actual: number | null;
  constructor(suit: string, expected: number | null, actual: number | null) {
    const show = (r: number | null): string => (r === null ? "no entry" : `revision ${r}`);
    super(`lock entry for '${suit}' changed: expected ${show(expected)}, found ${show(actual)}; review again`);
    this.name = "LockConflictError";
    this.suit = suit;
    this.expected = expected;
    this.actual = actual;
  }
}

// ---------- validation ----------

class Invalid extends Error {}

const HEX64 = /^[0-9a-f]{64}$/;
const VIAS: readonly Via[] = ["prompt", "yes", "local-origin", "restrict-only", "local-batch", "refused", "refused-noninteractive"];
// D5 removed milestone 1's "script" kind: a lock that still has one is unreadable (ruling R17).
const DEP_KINDS: readonly DepKind[] = ["npm", "pypi", "oci", "host"];
const DEP_STATUSES: readonly DepRecord["status"][] = ["pinned", "floating", "unpinned", "unknown-form"];

function fail(at: string, msg: string): never {
  throw new Invalid(`${at}: ${msg}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function obj(v: unknown, at: string): Record<string, unknown> {
  if (!isRecord(v)) fail(at, "must be an object");
  return v;
}

function str(v: unknown, at: string): string {
  if (typeof v !== "string") fail(at, "must be a string");
  return v;
}

function optStr(v: unknown, at: string): void {
  if (v !== undefined) str(v, at);
}

function hex64(v: unknown, at: string): void {
  if (typeof v !== "string" || !HEX64.test(v)) fail(at, "must be 64 lowercase hex characters");
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], at: string): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) fail(at, `must be one of ${allowed.join(", ")}`);
  return v as T;
}

function name(v: unknown, at: string): void {
  try {
    checkName(v, at, "suit.lock");
  } catch (err) {
    fail(at, (err as Error).message);
  }
}

function validateOrigin(v: unknown, at: string): Origin["kind"] {
  const o = obj(v, at);
  const kind = oneOf(o.kind, ["local", "remote", "unknown"] as const, `${at}.kind`);
  if (kind === "local") oneOf(o.createdBy, ["suit new", "migrate"] as const, `${at}.createdBy`);
  if (kind === "remote") {
    str(o.source, `${at}.source`);
    optStr(o.ref, `${at}.ref`);
    optStr(o.commit, `${at}.commit`);
  }
  return kind;
}

function validateItem(v: unknown, at: string): void {
  const it = obj(v, at);
  hex64(it.hash, `${at}.hash`);
  if (typeof it.restriction !== "boolean") fail(`${at}.restriction`, "must be a boolean");
  str(it.approvedAt, `${at}.approvedAt`);
  oneOf(it.via, VIAS, `${at}.via`);
}

/**
 * Only `artifact.treeHash` follows the 64-hex rule:
 * `digest` is an oci `sha256:<hex>` and `artifact.id` is 32 characters.
 */
function validateDep(v: unknown, at: string): void {
  const d = obj(v, at);
  str(d.key, `${at}.key`);
  str(d.owner, `${at}.owner`);
  oneOf(d.kind, DEP_KINDS, `${at}.kind`);
  str(d.spec, `${at}.spec`);
  oneOf(d.status, DEP_STATUSES, `${at}.status`);
  for (const k of ["name", "version", "digest", "bin", "reason", "resolvedPath", "launchPath", "addedFor"]) optStr(d[k], `${at}.${k}`);
  if (d.artifact !== undefined) {
    const a = obj(d.artifact, `${at}.artifact`);
    str(a.id, `${at}.artifact.id`);
    hex64(a.treeHash, `${at}.artifact.treeHash`);
    str(a.entry, `${at}.artifact.entry`);
  }
  if (d.closure !== undefined) {
    if (!Array.isArray(d.closure)) fail(`${at}.closure`, "must be a list");
    d.closure.forEach((c, i) => {
      const e = obj(c, `${at}.closure[${i}]`);
      for (const k of ["name", "version", "integrity", "publishedAt"]) str(e[k], `${at}.closure[${i}].${k}`);
    });
  }
  if (d.ageOverride !== undefined && typeof d.ageOverride !== "boolean") fail(`${at}.ageOverride`, "must be a boolean");
  if (d.floating !== undefined && d.floating !== true) fail(`${at}.floating`, "must be true when present");
  if (d.closureChange !== undefined) {
    const c = obj(d.closureChange, `${at}.closureChange`);
    for (const k of ["added", "removed"]) {
      const list = c[k];
      if (!Array.isArray(list)) fail(`${at}.closureChange.${k}`, "must be a list");
      list.forEach((v, i) => str(v, `${at}.closureChange.${k}[${i}]`));
    }
  }
}

function validateSnapshot(v: unknown, at: string): void {
  const s = obj(v, at);
  name(s.suit, `${at}.suit`);
  name(s.id, `${at}.id`);
  hex64(s.digest, `${at}.digest`);
}

function validateEntry(v: unknown, at: string): void {
  const e = obj(v, at);
  const rev = e.revision;
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 0) fail(`${at}.revision`, "must be a non-negative integer");
  const kind = validateOrigin(e.origin, `${at}.origin`);
  const items = obj(e.items, `${at}.items`);
  for (const [key, item] of Object.entries(items)) {
    validateItem(item, `${at}.items[${JSON.stringify(key)}]`);
    // D7: hashes only. A stored approved text is ignored, so no write carries it forward.
    delete (item as Record<string, unknown>).detail;
  }
  if (!Array.isArray(e.deps)) fail(`${at}.deps`, "must be a list");
  e.deps.forEach((d, i) => validateDep(d, `${at}.deps[${i}]`));
  if (!Array.isArray(e.inactive)) fail(`${at}.inactive`, "must be a list");
  e.inactive.forEach((x, i) => {
    const o = obj(x, `${at}.inactive[${i}]`);
    str(o.key, `${at}.inactive[${i}].key`);
    str(o.reason, `${at}.inactive[${i}].reason`);
  });
  if (e.snapshot !== undefined) validateSnapshot(e.snapshot, `${at}.snapshot`);

  // C7: "" only in a pre-review entry: the one recordLocalOrigin or
  // recordRemoteOrigin writes, or a renamed one that keeps only what the owner
  // refused or a review left out.
  const left = new Set((e.inactive as { key: string }[]).map((x) => x.key));
  const marks = Object.entries(items as Record<string, { via?: unknown }>);
  const preReview =
    rev === 0 &&
    (kind === "local" || kind === "remote" || marks.length + left.size > 0) &&
    marks.every(([key, item]) => item.via === "refused" || left.has(key)) &&
    e.deps.length === 0 &&
    e.snapshot === undefined;
  if (!(preReview && e.sourceManifestHash === "")) {
    if (e.sourceManifestHash === "") {
      fail(`${at}.sourceManifestHash`, "may be empty only in a pre-review local or remote entry (revision 0, nothing pinned)");
    }
    hex64(e.sourceManifestHash, `${at}.sourceManifestHash`);
  }
}

function validateLock(v: unknown): LockFileV2 {
  const doc = obj(v, "lock");
  if (doc.version !== 2) fail("version", `must be 2 (found ${JSON.stringify(doc.version)})`);
  const suits = obj(doc.suits, "suits");
  for (const [suit, entry] of Object.entries(suits)) {
    name(suit, `suits[${JSON.stringify(suit)}]`);
    validateEntry(entry, `suits.${suit}`);
  }
  return v as LockFileV2;
}

// ---------- reading ----------

const NOT_REGULAR = "suit.lock must be a regular file (not a link or directory)";

/**
 * Reads and validates the whole lock. Never turns an unreadable lock into an
 * empty one. A `suit.lock` that is a link (even a dangling one), a directory
 * or anything else but a regular file is unreadable, so `updateLock` never
 * replaces it (principle 5); it is read without following a link.
 */
export function readLockV2(): LockRead {
  const file = lockFilePath();
  let text: string;
  try {
    if (!fs.lstatSync(file).isFile()) return { state: "unreadable", error: NOT_REGULAR };
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!fs.fstatSync(fd).isFile()) return { state: "unreadable", error: NOT_REGULAR };
      text = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "missing" };
    if (code === "ELOOP") return { state: "unreadable", error: NOT_REGULAR };
    return { state: "unreadable", error: (err as Error).message };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { state: "unreadable", error: `not valid JSON: ${(err as Error).message}` };
  }
  try {
    return { state: "ok", lock: validateLock(parsed) };
  } catch (err) {
    if (err instanceof Invalid) return { state: "unreadable", error: err.message };
    throw err;
  }
}

function entryOf(read: LockRead, suit: string): SuitLock | undefined {
  if (read.state !== "ok") return undefined;
  return Object.prototype.hasOwnProperty.call(read.lock.suits, suit) ? read.lock.suits[suit] : undefined;
}

/** A missing or unreadable lock, or no entry, is "unknown": never proof of local authorship. */
export function originOf(read: LockRead, suit: string): "local" | "remote" | "unknown" {
  return entryOf(read, suit)?.origin.kind ?? "unknown";
}

/** The entry's revision, or null when the lock or the entry is absent or unreadable. */
export function revisionOf(read: LockRead, suit: string): number | null {
  return entryOf(read, suit)?.revision ?? null;
}

// ---------- writing ----------

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Builds the entry with absent optionals omitted (C16). */
function buildEntry(revision: number, next: Omit<SuitLock, "revision">): SuitLock {
  const out: SuitLock = {
    revision,
    origin: next.origin,
    sourceManifestHash: next.sourceManifestHash,
    items: next.items,
    deps: next.deps,
    inactive: next.inactive,
  };
  if (next.snapshot !== undefined) out.snapshot = next.snapshot;
  return out;
}

/**
 * Re-reads the lock under the file lock, then calls `change` with the current
 * document (an empty one when missing). Throws `LockUnreadableError`, leaving
 * the bytes untouched, when the lock is unreadable. Writes atomically.
 */
function updateLock(change: (lock: LockFileV2) => void): void {
  const file = lockFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withFileLock(file, () => {
    const read = readLockV2();
    if (read.state === "unreadable") throw new LockUnreadableError(file, read.error);
    const lock: LockFileV2 = read.state === "ok" ? read.lock : { version: 2, suits: {} };
    change(lock);
    // Refuse to write anything that would not read back as a valid lock.
    let checked: unknown;
    try {
      checked = validateLock(JSON.parse(JSON.stringify(lock)));
    } catch (err) {
      if (err instanceof Invalid) throw new TypeError(`refusing to write an invalid lock entry: ${err.message}`);
      throw err;
    }
    const text = `${JSON.stringify(checked, null, 2)}\n`;
    // Re-checked right before the rename: never replace a link or a directory (principle 5).
    const now = lstatOrNull(file);
    if (now !== null && !now.isFile()) throw new LockUnreadableError(file, NOT_REGULAR);
    const tmp = path.join(path.dirname(file), `.suit.lock.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  });
}

/**
 * Replaces `suit`'s entry whole, if its current revision is `expectedRevision`
 * (null: no entry yet). Returns the new revision.
 */
export function commitSuitLock(suit: string, expectedRevision: number | null, next: Omit<SuitLock, "revision">): number {
  checkName(suit, "suit name", "<suit name>");
  let written = -1;
  updateLock((lock) => {
    const current = Object.prototype.hasOwnProperty.call(lock.suits, suit) ? lock.suits[suit] : undefined;
    const actual = current?.revision ?? null;
    if (actual !== expectedRevision) throw new LockConflictError(suit, expectedRevision, actual);
    written = (actual ?? 0) + 1;
    lock.suits[suit] = buildEntry(written, next);
  });
  return written;
}

/**
 * Marks a suit the owner created here (`suit new`, `migrate`) as local, with
 * a pre-review entry (revision 0, empty manifest hash, nothing pinned).
 * Only when no entry exists: an existing entry is never re-labelled.
 */
export function recordLocalOrigin(suit: string, createdBy: "suit new" | "migrate"): void {
  checkName(suit, "suit name", "<suit name>");
  updateLock((lock) => {
    if (Object.prototype.hasOwnProperty.call(lock.suits, suit)) {
      throw new Error(`lock entry for '${suit}' already exists; its origin is not changed`);
    }
    lock.suits[suit] = {
      revision: 0,
      origin: { kind: "local", createdBy },
      sourceManifestHash: "",
      items: {},
      deps: [],
      inactive: [],
    };
  });
}

/**
 * Marks a suit that came from `source` (at `ref`, when one was named) as
 * remote, with a pre-review entry like `recordLocalOrigin`'s, so its review
 * asks per item. `suit migrate` uses it for a suit the legacy lock says was
 * installed. Only when no entry exists.
 */
export function recordRemoteOrigin(suit: string, source: string, ref?: string): void {
  checkName(suit, "suit name", "<suit name>");
  updateLock((lock) => {
    if (Object.prototype.hasOwnProperty.call(lock.suits, suit)) {
      throw new Error(`lock entry for '${suit}' already exists; its origin is not changed`);
    }
    lock.suits[suit] = {
      revision: 0,
      origin: ref === undefined ? { kind: "remote", source } : { kind: "remote", source, ref },
      sourceManifestHash: "",
      items: {},
      deps: [],
      inactive: [],
    };
  });
}

/** Drops `suit`'s entry, if it has one (`suit delete`). Nothing else in the lock changes. */
export function removeSuitLock(suit: string): void {
  checkName(suit, "suit name", "<suit name>");
  updateLock((lock) => {
    if (Object.prototype.hasOwnProperty.call(lock.suits, suit)) delete lock.suits[suit];
  });
}

/**
 * Moves `from`'s entry to `to` (`suit rename`) as a pre-review entry
 * (revision 0, no approvals, no snapshot), because the approvals, the manifest
 * hash and the snapshot belong to the old name and the manifest, now named
 * `to`, needs a review anyway. Its origin stays, and so do its refusals and
 * what was left out, so none of that returns unasked. An `unknown` entry with
 * neither is only dropped. Refuses when `to` already has an entry.
 */
export function renameSuitLock(from: string, to: string): void {
  checkName(from, "suit name", "<suit name>");
  checkName(to, "suit name", "<suit name>");
  updateLock((lock) => {
    const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(lock.suits, k);
    if (has(to)) throw new Error(`lock entry for '${to}' already exists; remove it or pick another name`);
    if (!has(from)) return;
    const { origin, items, inactive } = lock.suits[from] as SuitLock;
    delete lock.suits[from];
    const left = new Set(inactive.map((i) => i.key));
    const marks = Object.fromEntries(Object.entries(items).filter(([key, item]) => item.via === "refused" || left.has(key)));
    if (origin.kind === "unknown" && left.size + Object.keys(marks).length === 0) return;
    lock.suits[to] = { revision: 0, origin, sourceManifestHash: "", items: marks, deps: [], inactive };
  });
}
