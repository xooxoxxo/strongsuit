/**
 * `suit new <name> [--skills a,b]` (plan Task 15): writes a v2 `suit.yaml`
 * and records the suit as local (`recordLocalOrigin(name, "suit new")`).
 *
 * A skill missing from the library but present in `~/.claude/skills/<n>` is
 * copied in through `cmdImport` (a copy, never a link). `~/.claude` is under
 * `userHome()` (the OS home), not legacy `paths.ts` (preflight T15).
 * Every skill is checked before anything is written: one that is in neither
 * place exits 1 and names it, leaving the library, suits and lock untouched.
 */

import fs from "node:fs";
import path from "node:path";
import { libraryDir, lockFilePath, userHome } from "../../core/home.js";
import { LockUnreadableError, originOf, readLockV2, recordLocalOrigin } from "../../core/lock.js";
import { parseManifestV2 } from "../../core/manifest/parse.js";
import { checkName } from "../../core/manifest/types.js";
import { escapePath, escapeText } from "../../core/review/plan.js";
import { saveSuitV2, suitFile } from "../../core/suits.js";
import { err, EXIT, message, out } from "./format.js";
import { cmdImport } from "./import.js";

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function inLibrary(skill: string): boolean {
  return isDir(path.join(libraryDir(), "skills", skill));
}

export async function cmdNew(name: string, o: { skills?: string[]; json?: boolean }): Promise<number> {
  const json = o.json === true;
  // With --json the one error document goes to stdout (already escaped text), and no human line is printed.
  const fail = (text: string): number => {
    if (json) out(JSON.stringify({ state: "error", message: text }));
    else err(text);
    return EXIT.error;
  };
  const skills = [...new Set(o.skills ?? [])];
  let file: string;
  try {
    file = suitFile(name);
    for (const s of skills) checkName(s, "skill name", "suit new");
  } catch (e) {
    return fail(escapeText(message(e)));
  }
  if (fs.existsSync(file)) return fail(`suit '${name}' exists; edit ${escapePath(file)}`);
  if (fs.existsSync(path.dirname(file))) {
    return fail(`${escapePath(path.dirname(file))} exists without a suit.yaml; move it or pick another name`);
  }
  const read = readLockV2();
  if (read.state === "unreadable") return fail(escapeText(new LockUnreadableError(lockFilePath(), read.error).message));
  if (originOf(read, name) !== "unknown") {
    return fail(`${escapePath(lockFilePath())} already has an entry for suit '${name}' (suits.${name}) but there is no suit file; remove that entry or pick another name`);
  }

  const claudeSkills = path.join(userHome(), ".claude", "skills");
  const toCopy = skills.filter((s) => !inLibrary(s));
  const missing = toCopy.filter((s) => !isDir(path.join(claudeSkills, s)));
  if (missing.length > 0) return fail(`not in the library or ~/.claude/skills: ${missing.join(", ")}`);
  for (const s of toCopy) {
    const code = cmdImport(path.join(claudeSkills, s), { as: s, kind: "skills", quiet: true });
    if (code !== EXIT.ok) return json ? fail(`could not copy skill '${s}' from ~/.claude/skills into the library`) : code;
    if (!json) out(`copied skill '${s}' from ~/.claude/skills into the library`);
  }

  try {
    saveSuitV2(parseManifestV2({ version: 2, name, skills }, file));
    recordLocalOrigin(name, "suit new");
  } catch (e) {
    return fail(escapeText(message(e)));
  }
  if (json) {
    out(JSON.stringify({ state: "ok", suit: name }));
    return EXIT.ok;
  }
  out(`created suit '${name}': ${escapePath(file)}`);
  out(`review it before the first run: suit review ${name}`);
  return EXIT.ok;
}
