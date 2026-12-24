/**
 * The owner's notes on an item: `<home>/notes/<kind>/<name>.md`, outside the
 * item's own folder, so a note never makes a suit need review. Files are 0600
 * in 0700 dirs, written whole.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { strongsuitHome } from "./home.js";
import { checkName, type FileKind } from "./manifest/types.js";

export type RefKind = FileKind | "mcp";

function noteFile(kind: RefKind, name: string): string {
  checkName(name, `${kind} name`, "note");
  return path.join(strongsuitHome(), "notes", kind, `${name}.md`);
}

/** The note, or "" when there is none. */
export function readNote(kind: RefKind, name: string): string {
  try {
    return fs.readFileSync(noteFile(kind, name), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** Makes `dir`, 0700. A linked dir is the user's own and keeps its mode. */
function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isSymbolicLink()) fs.chmodSync(dir, 0o700);
}

/** Replaces the note; "" removes the file. */
export function writeNote(kind: RefKind, name: string, text: string): void {
  const file = noteFile(kind, name);
  if (text === "") {
    fs.rmSync(file, { force: true });
    return;
  }
  const dir = path.dirname(file);
  ensureDir(path.dirname(dir));
  ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
