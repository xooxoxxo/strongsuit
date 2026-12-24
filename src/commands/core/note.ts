/**
 * `suit note <kind:name> [--json]`: sets the owner's note on an item, read from
 * stdin (64 KiB at most). Blank input removes it. The item must exist: in the
 * library, in `~/.claude/skills`, or as a server a suit defines.
 */

import fs from "node:fs";
import path from "node:path";
import { libraryDir, userHome } from "../../core/home.js";
import { listLibraryMcp } from "../../core/mcp-library.js";
import { writeNote } from "../../core/notes.js";
import { escapeText } from "../../core/review/plan.js";
import { listSuitNames, loadSuitDoc } from "../../core/suits.js";
import { EditError, parseRef, type Ref } from "./edit.js";
import { err, EXIT, message, out } from "./format.js";
import { readStdin } from "./stdin.js";

const MAX_BYTES = 64 * 1024;

function isDir(p: string): boolean {
  return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
}

function exists({ kind, name }: Ref): boolean {
  if (kind === "mcp") {
    if (listLibraryMcp().some((e) => e.name === name)) return true;
    return listSuitNames().some((suit) => {
      try {
        return Object.hasOwn(loadSuitDoc(suit).manifest.mcp, name);
      } catch {
        return false;
      }
    });
  }
  const dir = path.join(libraryDir(), kind);
  if (isDir(path.join(dir, name))) return true;
  if (kind === "skills") return isDir(path.join(userHome(), ".claude", "skills", name));
  return fs.existsSync(path.join(dir, `${name}.md`));
}

export async function cmdNote(refArg: string, o: { json?: boolean }): Promise<number> {
  try {
    const ref = parseRef(refArg, "suit note");
    if (!exists(ref)) throw new EditError(`there is no ${ref.kind}:${ref.name}`);
    const text = await readStdin(MAX_BYTES);
    const notes = text.trim() === "" ? "" : text;
    writeNote(ref.kind, ref.name, notes);
    if (o.json === true) out(JSON.stringify({ state: "ok", kind: ref.kind, name: ref.name, notes }));
    else out(`${notes === "" ? "removed" : "saved"} the note on ${escapeText(`${ref.kind}:${ref.name}`)}`);
    return EXIT.ok;
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    else err(escapeText(message(e)));
    return EXIT.error;
  }
}
