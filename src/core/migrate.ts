/**
 * Copy-only migration (plan Task 16) from the legacy root
 * (`~/.claude/strongsuit`, or `$STRONGSUIT_LEGACY_HOME/strongsuit`) into the
 * strongsuit home. It reads the legacy files and never changes or deletes
 * them; an existing target is skipped, so a rerun is safe.
 *
 * - Library: legacy `library/<skill>` goes to `library/skills/<skill>`;
 *   `library/{commands,agents,rules}/*` keep their kind. A linked entry is
 *   copied from its target. Copies go through `copyTree`, and its R44 check
 *   runs at plan time: an entry it refuses, and every other entry that
 *   can't be taken, is `skip-unreadable` with its reason (ruling R47).
 * - Suits: each v1 `suits/<n>/suit.yaml` is converted (`convertV1ToV2`,
 *   hooks become Claude settings groups) and saved as v2. Origin: remote
 *   when the legacy lock has a `source` for it, else local (`migrate`).
 * - claudemd fragments: each `x-claude.claudemd` reference is resolved the
 *   way the legacy `@<ref>` import in `~/.claude/CLAUDE.md` did (absolute,
 *   `~/`, or relative to `~/.claude`), copied to
 *   `library/rules/<suit>-<stem>.md` (a suffix `-2`, `-3`… when that name
 *   is taken by other content) and added to the suit's rules. One that
 *   isn't found is reported and left out.
 * - Crash safety: a suit's origin is written before its manifest, so an
 *   interrupted run leaves a pre-review lock entry and no suit file, which
 *   the next run resumes.
 */

import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { readLockAt } from "../lock.js";
import { checkCopy, copyTree, CopyRefusedError } from "./copy.js";
import { libraryDir, lockFilePath, suitsDir, userHome } from "./home.js";
import { LockUnreadableError, readLockV2, recordLocalOrigin, recordRemoteOrigin, type Origin, type SuitLock } from "./lock.js";
import { checkName, type FileKind, type ManifestV2 } from "./manifest/types.js";
import { convertV1ToV2 } from "./manifest/v1.js";
import { saveSuitV2, yamlErrorText } from "./suits.js";

export interface MigratePlan {
  suits: { name: string; from: string; to: string; origin: Origin; action: "copy" | "skip-exists" | "skip-unreadable"; reason?: string }[];
  /** `skip-unreadable` and `reason` per ruling R47. */
  library: { kind: FileKind; name: string; from: string; to: string; action: "copy" | "copy-link-target" | "skip-exists" | "skip-unreadable"; reason?: string }[];
  /** `reason`: why an `unresolved` ref was left out. */
  fragments: { suit: string; ref: string; resolved?: string; rule?: string; action: "copy-as-rule" | "unresolved"; reason?: string }[];
}

export interface MigrateResult {
  copied: number;
  /** Already in the strongsuit home. */
  skipped: number;
  /** Left out: couldn't be read or copied. */
  unreadable: number;
  unresolved: number;
}

/** A fragment that isn't a file the legacy import would have read. */
export const FRAGMENT_NOT_FOUND = "wasn't found";

/** The legacy Claude home: `STRONGSUIT_LEGACY_HOME`, else `~/.claude`. Read at call time. */
export function legacyClaudeHome(): string {
  return path.resolve(process.env.STRONGSUIT_LEGACY_HOME || path.join(userHome(), ".claude"));
}

/** The legacy strongsuit root: `<legacy Claude home>/strongsuit`. */
export function defaultLegacyRoot(): string {
  return path.join(legacyClaudeHome(), "strongsuit");
}

const OTHER_KINDS = ["commands", "agents", "rules"] as const;

/** Files the OS leaves in folders (`.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`): ignored without a word (R48). */
export function isOsLitter(name: string): boolean {
  const lower = name.toLowerCase();
  return name === ".DS_Store" || name.startsWith("._") || lower === "thumbs.db" || lower === "desktop.ini";
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** The entries of `dir`, sorted, without OS litter; none when it doesn't exist. */
function readDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((e) => !isOsLitter(e)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

function validName(name: string): boolean {
  try {
    checkName(name, "name", "<migrate>");
    return true;
  } catch {
    return false;
  }
}

/** Whether `<kind>/<name>` (either form) is already in the library. */
function inLibrary(kind: FileKind, name: string): boolean {
  const dir = path.join(libraryDir(), kind);
  return lstatOrNull(path.join(dir, name)) !== null || lstatOrNull(path.join(dir, `${name}.md`)) !== null;
}

/**
 * One legacy library entry: a directory (or a link to one), or for kinds
 * other than skills a `<name>.md` file (or a link to one). Anything else,
 * and an entry whose copy `copyTree` would refuse, is `skip-unreadable`.
 */
function planEntry(kind: FileKind, dir: string, entry: string): MigratePlan["library"][number] {
  const from = path.join(dir, entry);
  const st = statOrNull(from);
  const single = st?.isFile() === true && kind !== "skills" && entry.endsWith(".md");
  const name = single ? entry.slice(0, -3) : entry;
  const to = path.join(libraryDir(), kind, entry);
  const unreadable = (reason: string): MigratePlan["library"][number] => ({ kind, name, from, to, action: "skip-unreadable", reason });
  if (st === null) return unreadable("a link that points nowhere");
  if (!st.isDirectory() && !single) {
    return unreadable(kind === "skills" ? "not a skill folder" : `not a folder or a .md file`);
  }
  if (!validName(name)) return unreadable("a name the library can't hold (letters, digits, '.', '_', '-')");
  if (inLibrary(kind, name)) return { kind, name, from, to, action: "skip-exists" };
  try {
    checkCopy(from);
  } catch (err) {
    return unreadable(err instanceof CopyRefusedError ? err.message : `can't be read (${(err as Error).message})`);
  }
  const linked = lstatOrNull(from)?.isSymbolicLink() === true;
  return { kind, name, from, to, action: linked ? "copy-link-target" : "copy" };
}

function planLibrary(legacyRoot: string): MigratePlan["library"] {
  const lib = path.join(legacyRoot, "library");
  const out: MigratePlan["library"] = [];
  for (const entry of readDir(lib)) {
    if ((OTHER_KINDS as readonly string[]).includes(entry)) continue;
    out.push(planEntry("skills", lib, entry));
  }
  for (const kind of OTHER_KINDS) {
    const dir = path.join(lib, kind);
    for (const entry of readDir(dir)) out.push(planEntry(kind, dir, entry));
  }
  return out;
}

/** The legacy `@<ref>` resolution: absolute, `~/`, or relative to the Claude home (CLAUDE.md's folder). */
function resolveRef(ref: string, claudeHome: string): string {
  if (ref.startsWith("~/")) return path.join(userHome(), ref.slice(2));
  return path.resolve(claudeHome, ref);
}

/** `<suit>-<stem>`, with any character a name can't hold turned into `-`. */
function ruleName(suit: string, file: string): string {
  const stem = path.basename(file).replace(/\.md$/i, "");
  return `${suit}-${stem}`.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.+$/, "");
}

/** Whether library rule `name` is the single file `<name>.md` holding exactly `bytes`. */
function sameRule(name: string, bytes: Buffer): boolean {
  try {
    return fs.readFileSync(path.join(libraryDir(), "rules", `${name}.md`)).equals(bytes);
  } catch {
    return false;
  }
}

/**
 * The rule name for a fragment: `base`, else `base-2`, `base-3`…, the first
 * that isn't taken by another fragment of this plan, a legacy rule being
 * copied, or a library rule with other content. A library rule with the
 * same bytes (an interrupted earlier run) is used as is. `undefined` when
 * the next candidate is a name the library can't hold (too long): later
 * suffixes are only longer.
 */
function pickRule(base: string, bytes: Buffer, taken: Set<string>): string | undefined {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!validName(name)) return undefined;
    if (taken.has(name.toLowerCase())) continue;
    if (inLibrary("rules", name) && !sameRule(name, bytes)) continue;
    return name;
  }
}

/** The suit's v1 manifest converted; throws with the reason it can't be. */
function convertLegacy(name: string, file: string): ManifestV2 {
  checkName(name, "suit name", file);
  let doc: unknown;
  try {
    doc = parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== undefined) throw err;
    throw new Error(yamlErrorText(err));
  }
  const { manifest } = convertV1ToV2(doc, file);
  if (manifest.name !== name) throw new Error(`manifest name '${manifest.name}' must match its directory '${name}'`);
  return manifest;
}

function claudemdRefs(m: ManifestV2): unknown[] {
  const c = m.x.claude;
  if (c === undefined || !Object.prototype.hasOwnProperty.call(c, "claudemd")) return [];
  const refs = c.claudemd;
  return Array.isArray(refs) ? refs : [refs];
}

/** A lock entry an interrupted migration left: pre-review (nothing pinned) with the origin this run would write. */
function resumable(entry: SuitLock, origin: Origin): boolean {
  return (
    entry.revision === 0 &&
    entry.sourceManifestHash === "" &&
    Object.keys(entry.items).length === 0 &&
    entry.snapshot === undefined &&
    JSON.stringify(entry.origin) === JSON.stringify(origin)
  );
}

/**
 * What a migration of `legacyRoot` would do. Reads only: nothing is
 * written, here or in the legacy root. An unreadable lock is refused.
 */
export function planMigration(legacyRoot: string = defaultLegacyRoot()): MigratePlan {
  const claudeHome = path.dirname(legacyRoot);
  const legacyLock = readLockAt(path.join(legacyRoot, "suit.lock"));
  const lockRead = readLockV2();
  // Refuse before anything is copied: a suit saved without its lock entry would be skipped by every rerun.
  if (lockRead.state === "unreadable") throw new LockUnreadableError(lockFilePath(), lockRead.error);
  const plan: MigratePlan = { suits: [], library: planLibrary(legacyRoot), fragments: [] };

  const entries = lockRead.state === "ok" ? lockRead.lock.suits : {};
  // Rule names a fragment can't take: legacy rules this plan copies, and fragments already placed.
  const taken = new Set(plan.library.filter((e) => e.kind === "rules" && e.action !== "skip-unreadable").map((e) => e.name.toLowerCase()));
  const leftOut = new Map(plan.library.filter((e) => e.action === "skip-unreadable").map((e) => [`${e.kind}:${e.name}`, e]));

  const suitsRoot = path.join(legacyRoot, "suits");
  for (const name of readDir(suitsRoot)) {
    const from = path.join(suitsRoot, name, "suit.yaml");
    const to = path.join(suitsDir(), name, "suit.yaml");
    const prior = Object.prototype.hasOwnProperty.call(legacyLock.suits, name) ? legacyLock.suits[name] : undefined;
    const source = typeof prior?.source === "string" && prior.source !== "" ? prior.source : undefined;
    const origin: Origin =
      source === undefined
        ? { kind: "local", createdBy: "migrate" }
        : typeof prior?.ref === "string" && prior.ref !== ""
          ? { kind: "remote", source, ref: prior.ref }
          : { kind: "remote", source };
    if (statOrNull(from)?.isFile() !== true) {
      const reason = statOrNull(path.join(suitsRoot, name))?.isDirectory() === true ? "no suit.yaml in its folder" : "not a suit folder";
      plan.suits.push({ name, from, to, origin, action: "skip-unreadable", reason });
      continue;
    }
    let manifest: ManifestV2;
    try {
      manifest = convertLegacy(name, from);
    } catch (err) {
      plan.suits.push({ name, from, to, origin, action: "skip-unreadable", reason: (err as Error).message });
      continue;
    }
    const entry = Object.prototype.hasOwnProperty.call(entries, name) ? entries[name] : undefined;
    if (lstatOrNull(to) !== null || (entry !== undefined && !resumable(entry, origin))) {
      const reason = lstatOrNull(to) !== null ? "already in the strongsuit home" : "the lock already has an entry for it";
      plan.suits.push({ name, from, to, origin, action: "skip-exists", reason });
      continue;
    }
    const missing = (["skills", "commands", "agents", "rules"] as const).flatMap((k) => manifest[k].filter((n) => leftOut.has(`${k}:${n}`)).map((n) => `${k}/${n}`));
    const item: MigratePlan["suits"][number] = { name, from, to, origin, action: "copy" };
    if (missing.length > 0) item.reason = `names what was left out: ${missing.join(", ")}`;
    plan.suits.push(item);
    for (const ref of claudemdRefs(manifest)) {
      if (typeof ref !== "string" || ref.trim() === "") {
        plan.fragments.push({ suit: name, ref: String(ref), action: "unresolved", reason: "isn't a file reference" });
        continue;
      }
      const resolved = resolveRef(ref, claudeHome);
      let bytes: Buffer;
      try {
        if (statOrNull(resolved)?.isFile() !== true) throw new Error("not a file");
        bytes = fs.readFileSync(resolved);
      } catch {
        plan.fragments.push({ suit: name, ref, action: "unresolved", reason: FRAGMENT_NOT_FOUND });
        continue;
      }
      const base = ruleName(name, resolved);
      if (!validName(base)) {
        plan.fragments.push({ suit: name, ref, resolved, action: "unresolved", reason: `gives the rule name '${base}', which the library can't hold` });
        continue;
      }
      const rule = pickRule(base, bytes, taken);
      if (rule === undefined) {
        plan.fragments.push({ suit: name, ref, resolved, action: "unresolved", reason: `gives the rule name '${base}', which is taken, and no suffixed name fits the library` });
        continue;
      }
      taken.add(rule.toLowerCase());
      plan.fragments.push({ suit: name, ref, resolved, rule, action: "copy-as-rule" });
    }
  }
  return plan;
}

/** The suit's v2 manifest: claudemd removed, its resolved fragments added as rules. */
function migratedManifest(s: MigratePlan["suits"][number], fragments: MigratePlan["fragments"]): ManifestV2 {
  const m = convertLegacy(s.name, s.from);
  const claude = m.x.claude;
  if (claude !== undefined) {
    const rest = { ...claude };
    delete rest.claudemd;
    if (Object.keys(rest).length === 0) delete m.x.claude;
    else m.x.claude = rest;
  }
  const rules = [...m.rules];
  for (const f of fragments) {
    if (f.suit === s.name && f.action === "copy-as-rule" && f.rule !== undefined && !rules.includes(f.rule)) rules.push(f.rule);
  }
  return { ...m, rules };
}

function hasLockEntry(name: string): boolean {
  const read = readLockV2();
  return read.state === "ok" && Object.prototype.hasOwnProperty.call(read.lock.suits, name);
}

/**
 * Carries out `plan`: library entries, then fragment rules, then suits (the
 * origin in the lock, then the v2 manifest through `saveSuitV2`). Targets
 * that exist by now are skipped; an entry whose copy is refused now is
 * counted unreadable and the rest go on. Never writes in the legacy root.
 */
export function applyMigration(plan: MigratePlan): MigrateResult {
  const r: MigrateResult = { copied: 0, skipped: 0, unreadable: 0, unresolved: 0 };

  for (const e of plan.library) {
    if (e.action === "skip-unreadable") {
      r.unreadable++;
      continue;
    }
    if (e.action === "skip-exists" || inLibrary(e.kind, e.name)) {
      r.skipped++;
      continue;
    }
    try {
      copyTree(e.from, e.to);
    } catch (err) {
      if (!(err instanceof CopyRefusedError)) throw err;
      r.unreadable++;
      continue;
    }
    r.copied++;
  }

  for (const f of plan.fragments) {
    if (f.action === "unresolved" || f.resolved === undefined || f.rule === undefined) {
      r.unresolved++;
      continue;
    }
    // pickRule only kept an existing rule whose bytes are this fragment's.
    if (inLibrary("rules", f.rule)) {
      r.skipped++;
      continue;
    }
    copyTree(f.resolved, path.join(libraryDir(), "rules", `${f.rule}.md`));
    r.copied++;
  }

  for (const s of plan.suits) {
    if (s.action === "skip-unreadable") {
      r.unreadable++;
      continue;
    }
    if (s.action !== "copy" || lstatOrNull(s.to) !== null) {
      r.skipped++;
      continue;
    }
    const m = migratedManifest(s, plan.fragments);
    // The origin first: a crash before the save leaves an entry the next run resumes (planMigration's `resumable`).
    if (!hasLockEntry(s.name)) {
      if (s.origin.kind === "remote") recordRemoteOrigin(s.name, s.origin.source, s.origin.ref);
      else recordLocalOrigin(s.name, "migrate");
    }
    saveSuitV2(m);
    r.copied++;
  }
  return r;
}
