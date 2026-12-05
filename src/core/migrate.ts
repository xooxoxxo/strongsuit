/**
 * Copy-only migration (plan Task 16) from the legacy root
 * (`~/.claude/strongsuit`, or `$STRONGSUIT_LEGACY_HOME/strongsuit`) into the
 * strongsuit home. It reads the legacy files and never changes or deletes
 * them; an existing target is skipped, so a rerun is safe.
 *
 * - Library: legacy `library/<skill>` goes to `library/skills/<skill>`;
 *   `library/{commands,agents,rules}/*` keep their kind. A linked entry is
 *   copied from its target. Copies go through `copyTree` (R44).
 * - Suits: each v1 `suits/<n>/suit.yaml` is converted (`convertV1ToV2`,
 *   hooks become Claude settings groups) and saved as v2. Origin: remote
 *   when the legacy lock has a `source` for it, else local (`migrate`).
 * - claudemd fragments: each `x-claude.claudemd` reference is resolved the
 *   way the legacy `@<ref>` import in `~/.claude/CLAUDE.md` did (absolute,
 *   `~/`, or relative to `~/.claude`), copied to
 *   `library/rules/<suit>-<stem>.md` and added to the suit's rules. One
 *   that isn't found is reported and left out.
 */

import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { readLockAt } from "../lock.js";
import { copyTree } from "./copy.js";
import { libraryDir, lockFilePath, suitsDir, userHome } from "./home.js";
import { LockUnreadableError, readLockV2, recordLocalOrigin, recordRemoteOrigin, type Origin } from "./lock.js";
import { checkName, type FileKind, type ManifestV2 } from "./manifest/types.js";
import { convertV1ToV2 } from "./manifest/v1.js";
import { saveSuitV2, yamlErrorText } from "./suits.js";

export interface MigratePlan {
  suits: { name: string; from: string; to: string; origin: Origin; action: "copy" | "skip-exists" | "skip-unreadable"; reason?: string }[];
  library: { kind: FileKind; name: string; from: string; to: string; action: "copy" | "copy-link-target" | "skip-exists" }[];
  fragments: { suit: string; ref: string; resolved?: string; rule?: string; action: "copy-as-rule" | "unresolved" }[];
}

/** The legacy Claude home: `STRONGSUIT_LEGACY_HOME`, else `~/.claude`. Read at call time. */
export function legacyClaudeHome(): string {
  return path.resolve(process.env.STRONGSUIT_LEGACY_HOME || path.join(userHome(), ".claude"));
}

/** The legacy strongsuit root: `<legacy Claude home>/strongsuit`. */
export function defaultLegacyRoot(): string {
  return path.join(legacyClaudeHome(), "strongsuit");
}

const OTHER_KINDS = ["commands", "agents", "rules"] as const;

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

function readDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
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
 * other than skills a `<name>.md` file (or a link to one). A dangling link,
 * an entry of another type and a name the core refuses are not planned.
 */
function planEntry(kind: FileKind, dir: string, entry: string): MigratePlan["library"][number] | null {
  const from = path.join(dir, entry);
  const st = statOrNull(from);
  if (st === null) return null;
  let name: string;
  if (st.isDirectory()) name = entry;
  else if (st.isFile() && kind !== "skills" && entry.endsWith(".md")) name = entry.slice(0, -3);
  else return null;
  if (!validName(name)) return null;
  const to = path.join(libraryDir(), kind, entry);
  const linked = lstatOrNull(from)?.isSymbolicLink() === true;
  const action = inLibrary(kind, name) ? "skip-exists" : linked ? "copy-link-target" : "copy";
  return { kind, name, from, to, action };
}

function planLibrary(legacyRoot: string): MigratePlan["library"] {
  const lib = path.join(legacyRoot, "library");
  const out: MigratePlan["library"] = [];
  for (const entry of readDir(lib)) {
    if ((OTHER_KINDS as readonly string[]).includes(entry)) continue;
    const e = planEntry("skills", lib, entry);
    if (e !== null) out.push(e);
  }
  for (const kind of OTHER_KINDS) {
    const dir = path.join(lib, kind);
    for (const entry of readDir(dir)) {
      const e = planEntry(kind, dir, entry);
      if (e !== null) out.push(e);
    }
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
  const locked = new Set(lockRead.state === "ok" ? Object.keys(lockRead.lock.suits) : []);
  const plan: MigratePlan = { suits: [], library: planLibrary(legacyRoot), fragments: [] };

  const suitsRoot = path.join(legacyRoot, "suits");
  for (const name of readDir(suitsRoot)) {
    const from = path.join(suitsRoot, name, "suit.yaml");
    if (statOrNull(from)?.isFile() !== true) continue;
    const prior = Object.prototype.hasOwnProperty.call(legacyLock.suits, name) ? legacyLock.suits[name] : undefined;
    const source = typeof prior?.source === "string" && prior.source !== "" ? prior.source : undefined;
    const origin: Origin =
      source === undefined
        ? { kind: "local", createdBy: "migrate" }
        : typeof prior?.ref === "string" && prior.ref !== ""
          ? { kind: "remote", source, ref: prior.ref }
          : { kind: "remote", source };
    const to = path.join(suitsDir(), name, "suit.yaml");
    let manifest: ManifestV2;
    try {
      manifest = convertLegacy(name, from);
    } catch (err) {
      plan.suits.push({ name, from, to, origin, action: "skip-unreadable", reason: (err as Error).message });
      continue;
    }
    if (lstatOrNull(to) !== null || locked.has(name)) {
      const reason = lstatOrNull(to) !== null ? "already in the strongsuit home" : "the lock already has an entry for it";
      plan.suits.push({ name, from, to, origin, action: "skip-exists", reason });
      continue;
    }
    plan.suits.push({ name, from, to, origin, action: "copy" });
    for (const ref of claudemdRefs(manifest)) {
      if (typeof ref !== "string" || ref.trim() === "") {
        plan.fragments.push({ suit: name, ref: String(ref), action: "unresolved" });
        continue;
      }
      const resolved = resolveRef(ref, claudeHome);
      if (statOrNull(resolved)?.isFile() !== true || !validName(ruleName(name, resolved))) {
        plan.fragments.push({ suit: name, ref, action: "unresolved" });
        continue;
      }
      plan.fragments.push({ suit: name, ref, resolved, rule: ruleName(name, resolved), action: "copy-as-rule" });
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

/**
 * Carries out `plan`: library entries, then fragment rules, then suits (the
 * v2 manifest through `saveSuitV2`, then the origin in the lock). Targets
 * that exist by now are skipped. Never writes in the legacy root.
 */
export function applyMigration(plan: MigratePlan): { copied: number; skipped: number; unresolved: number } {
  let copied = 0;
  let skipped = 0;
  let unresolved = 0;

  for (const e of plan.library) {
    if (e.action === "skip-exists" || inLibrary(e.kind, e.name)) {
      skipped++;
      continue;
    }
    copyTree(e.from, e.to);
    copied++;
  }

  for (const f of plan.fragments) {
    if (f.action === "unresolved" || f.resolved === undefined || f.rule === undefined) {
      unresolved++;
      continue;
    }
    if (inLibrary("rules", f.rule)) {
      skipped++;
      continue;
    }
    copyTree(f.resolved, path.join(libraryDir(), "rules", `${f.rule}.md`));
    copied++;
  }

  for (const s of plan.suits) {
    if (s.action !== "copy" || lstatOrNull(s.to) !== null) {
      skipped++;
      continue;
    }
    saveSuitV2(migratedManifest(s, plan.fragments));
    if (s.origin.kind === "remote") recordRemoteOrigin(s.name, s.origin.source, s.origin.ref);
    else recordLocalOrigin(s.name, "migrate");
    copied++;
  }
  return { copied, skipped, unresolved };
}
