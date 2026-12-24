/**
 * `suit rename <from> <to> [--json]` and `suit delete <suit> [--json]`.
 *
 * Both refuse a suit another suit `extends` (the message names those suits;
 * a suit that fails to load is skipped) and a linked suit dir or suit.yaml
 * (the target is not ours to move or remove). Delete first keeps the suit's own
 * MCP servers in the library (refusing when `suit.yaml` can't be read), then
 * removes `suits/<name>/` and the suit's lock entry. It removes nothing from the
 * library; cached builds, snapshots and package copies are left to `suit prune`.
 *
 * Rename moves the dir with one `renameSync`, then rewrites the manifest's
 * `name` (loadSuitDoc requires it to match the dir) and moves the lock entry
 * (origin kept, pins reset: see `renameSuitLock`), and session records name
 * `to` where they named `from`, and the library's `<server>-from-<from>` copies are
 * also saved as `-from-<to>`. A failed step rolls the earlier ones back (extra
 * library copies may stay). `--json` prints one document on stdout, errors included
 * (`{"state":"error","message"}`, exit 1).
 */

import fs from "node:fs";
import path from "node:path";
import { lstatOrNull } from "../../fsutil.js";
import { lockFilePath } from "../../core/home.js";
import { LockUnreadableError, readLockV2, removeSuitLock, renameSuitLock } from "../../core/lock.js";
import { renameSuitInSessions } from "../../core/launch/sessions.js";
import { checkName } from "../../core/manifest/types.js";
import { keepCopy, keepServer, readLibraryMcp, suitCopies } from "../../core/mcp-library.js";
import { escapeText } from "../../core/review/plan.js";
import { listSuitNames, loadSuitDoc, saveSuitV2, suitFile } from "../../core/suits.js";
import { err, EXIT, message, out } from "./format.js";

class Refused extends Error {}

const quoted = (names: string[]): string => names.map((n) => `'${n}'`).join(", ");

/** The suits (other than `target`) whose `extends` names it. Suits that fail to load are skipped. */
function extendedBy(target: string): string[] {
  const out: string[] = [];
  for (const n of listSuitNames()) {
    if (n === target) continue;
    try {
      if (loadSuitDoc(n).manifest.extends.includes(target)) out.push(n);
    } catch {
      // unloadable: it cannot be said to extend anything
    }
  }
  return out;
}

/** Checks that `name` is a plain, existing suit dir with a suit.yaml, and that nothing extends it. */
function checkTarget(name: string, verb: string): void {
  const file = suitFile(name);
  const dir = path.dirname(file);
  const st = lstatOrNull(dir);
  if (st === null || lstatOrNull(file) === null) throw new Refused(`suit '${name}' not found`);
  if (st.isSymbolicLink() || lstatOrNull(file)?.isSymbolicLink() === true) {
    throw new Refused(`suit '${name}' is a link; ${verb} its target yourself`);
  }
  if (!st.isDirectory()) throw new Refused(`suit '${name}' is not a directory`);
  const kids = extendedBy(name);
  if (kids.length > 0) throw new Refused(`suit '${name}' is extended by ${quoted(kids)}; change their 'extends' first`);
}

function requireLockReadable(): void {
  const read = readLockV2();
  if (read.state === "unreadable") throw new LockUnreadableError(lockFilePath(), read.error);
}

function finish(o: { json?: boolean }, doc: Record<string, unknown>, line: string): number {
  if (o.json === true) out(JSON.stringify({ state: "ok", ...doc }));
  else out(line);
  return EXIT.ok;
}

function fail(o: { json?: boolean }, e: unknown): number {
  const text = e instanceof Refused ? e.message : message(e);
  if (o.json === true) out(JSON.stringify({ state: "error", message: text }));
  else err(escapeText(text));
  return EXIT.error;
}

export async function cmdRename(from: string, to: string, o: { json?: boolean }): Promise<number> {
  try {
    checkName(from, "suit name", "suit rename");
    checkName(to, "suit name", "suit rename");
    if (from === to) throw new Refused(`'${from}' is already named that`);
    checkTarget(from, "rename");
    const doc = loadSuitDoc(from);
    if (doc.readOnly) throw new Refused(`suit '${from}' is read-only (a version 1 manifest); migrate it first`);
    const toFile = suitFile(to);
    if (lstatOrNull(path.dirname(toFile)) !== null) throw new Refused(`suit '${to}' exists`);
    requireLockReadable();

    const oldDir = path.dirname(doc.file);
    const newDir = path.dirname(toFile);
    const original = fs.readFileSync(doc.file);
    fs.renameSync(oldDir, newDir);
    let restoreSessions: (() => void) | undefined;
    try {
      // saveSuitV2 loads an existing file back and needs name and dir to agree, so write fresh.
      fs.rmSync(toFile);
      saveSuitV2({ ...doc.manifest, name: to });
      // Or ticking a server again would take the library's without asking. The originals stay.
      for (const c of suitCopies(from)) keepCopy(to, c.server, readLibraryMcp(c.name)!);
      // Before the lock: the sessions can be put back, the lock's pins can't.
      restoreSessions = renameSuitInSessions(from, to);
      renameSuitLock(from, to);
    } catch (e) {
      try {
        restoreSessions?.();
      } catch {
        // The files still go back, and the first error is the one to report.
      }
      fs.rmSync(toFile, { force: true });
      fs.writeFileSync(path.join(newDir, "suit.yaml"), original);
      fs.renameSync(newDir, oldDir);
      throw e;
    }
    return finish(o, { from, to }, `renamed suit '${from}' to '${to}'`);
  } catch (e) {
    return fail(o, e);
  }
}

export async function cmdDelete(name: string, o: { json?: boolean }): Promise<number> {
  try {
    checkName(name, "suit name", "suit delete");
    checkTarget(name, "delete");
    requireLockReadable();
    let mcp;
    try {
      mcp = loadSuitDoc(name).manifest.mcp;
    } catch {
      throw new Refused("suit.yaml can't be read, so its MCP settings can't be kept; fix it or remove the folder yourself");
    }
    const kept = Object.keys(mcp).map((server) => ({ server, as: keepServer(name, server, mcp[server]) }));
    // Entry first: a failure here leaves the suit whole. A stale entry would block `suit new <name>`.
    removeSuitLock(name);
    fs.rmSync(path.dirname(suitFile(name)), { recursive: true, force: true });
    const names = kept.map((k) => escapeText(k.as)).join(", ");
    const note = kept.length === 0 ? "the library is untouched" : `MCP settings kept in the library: ${names}`;
    return finish(o, { suit: name, kept }, `deleted suit '${name}' (${note})`);
  } catch (e) {
    return fail(o, e);
  }
}
