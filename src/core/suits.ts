/**
 * The suit store: `suits/<name>/suit.yaml` under the strongsuit home.
 *
 * v1 manifests load read-only (converted to v2 in memory). A manifest that
 * fails to parse is never overwritten (principle 5), and there is no delete.
 * Writes are atomic (temp file + rename) under the file's lock.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";
import { lstatOrNull } from "../fsutil.js";
import { withFileLock } from "./fslock.js";
import { sha256Hex } from "./hash.js";
import { suitsDir } from "./home.js";
import { parseManifestV2 } from "./manifest/parse.js";
import { serializeManifestV2 } from "./manifest/serialize.js";
import { checkName, ManifestError, type ManifestV2 } from "./manifest/types.js";
import { convertV1ToV2, V1_TOP_KEYS } from "./manifest/v1.js";

export interface SuitDoc {
  name: string;
  file: string;
  version: 1 | 2;
  manifest: ManifestV2;
  readOnly: boolean;
  warnings: string[];
  /** sha256 hex of the file bytes; pass it to `saveSuitV2` to refuse a concurrent edit. */
  rawHash: string;
}

const MANIFEST = "suit.yaml";

/** Path of a suit's manifest. The name must be a valid suit name. */
export function suitFile(name: string): string {
  checkName(name, "suit name", "<suit name>");
  return path.join(suitsDir(), name, MANIFEST);
}

function isValidName(name: string): boolean {
  try {
    checkName(name, "suit name", "<suit name>");
    return true;
  } catch {
    return false;
  }
}

/**
 * Sorted names of the dirs under `suits/` that have a valid name and a
 * `suit.yaml` file. A link to a dir counts (it loads read-only).
 */
export function listSuitNames(): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(suitsDir(), { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && isValidName(e.name))
    .filter((e) => {
      try {
        return fs.statSync(path.join(suitsDir(), e.name, MANIFEST)).isFile();
      } catch {
        return false;
      }
    })
    .map((e) => e.name)
    .sort();
}

/**
 * A YAML parse error as `invalid YAML at line L, column C`. The parser's own
 * message quotes the offending source line, which can hold a literal secret,
 * so it is never used: only the position (and the error code, a fixed word).
 */
export function yamlErrorText(err: unknown): string {
  const e = err as { linePos?: { line: number; col: number }[]; code?: unknown };
  const pos = Array.isArray(e?.linePos) ? e.linePos[0] : undefined;
  const at = pos !== undefined && Number.isInteger(pos.line) && Number.isInteger(pos.col) ? ` at line ${pos.line}, column ${pos.col}` : "";
  const code = typeof e?.code === "string" && /^[A-Z_]{1,40}$/.test(e.code) ? ` (${e.code})` : "";
  return `invalid YAML${at}${code}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Picks v1 or v2 from `version` and the shape, before any key validation, so a
 * v1 file never gets a v2 "unknown field" error.
 */
function detectVersion(doc: Record<string, unknown>, file: string): 1 | 2 {
  if (Object.prototype.hasOwnProperty.call(doc, "version")) {
    if (doc.version === 2) return 2;
    if (doc.version === 1) return 1;
    throw new ManifestError(file, "version", `unsupported version ${JSON.stringify(doc.version)} (expected 1 or 2)`);
  }
  const foreign = Object.keys(doc).filter((k) => !V1_TOP_KEYS.includes(k));
  if (foreign.length === 0) return 1;
  throw new ManifestError(
    file,
    "version",
    `no version, but '${foreign[0]}' is not a v1 field; add 'version: 2' for a v2 manifest`,
  );
}

function loadFile(name: string, file: string): SuitDoc {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ManifestError(file, "", `suit '${name}' not found`);
    }
    throw err;
  }
  const rawHash = sha256Hex(bytes);
  let doc: unknown;
  try {
    doc = parse(bytes.toString("utf8"));
  } catch (err) {
    throw new ManifestError(file, "", yamlErrorText(err));
  }
  if (!isPlainObject(doc)) throw new ManifestError(file, "", "manifest must be a mapping");

  const version = detectVersion(doc, file);
  let manifest: ManifestV2;
  let warnings: string[] = [];
  if (version === 2) {
    manifest = parseManifestV2(doc, file);
  } else {
    ({ manifest, warnings } = convertV1ToV2(doc, file));
  }
  if (manifest.name !== name) {
    throw new ManifestError(file, "name", `manifest name '${manifest.name}' must match its directory '${name}'`);
  }
  // saveSuitV2 refuses a linked suit dir or suit.yaml, so either is read-only.
  const linked = isLink(path.dirname(file)) || isLink(file);
  return { name, file, version, manifest, readOnly: version === 1 || linked, warnings, rawHash };
}

/** Loads and validates `suits/<name>/suit.yaml`. Throws `ManifestError` with the YAML line on a syntax error. */
export function loadSuitDoc(name: string): SuitDoc {
  return loadFile(name, suitFile(name));
}

/**
 * Writes a v2 manifest to `suits/<m.name>/suit.yaml`, atomically, under the
 * file's lock. Refuses, leaving the file untouched, when the existing file is
 * v1 or fails to parse, or when `suit.yaml` or the suit directory is a symlink:
 * the rename would replace the user's link, not update its target.
 *
 * With `expectedRawHash` (a `SuitDoc.rawHash`), also refuses when the file's
 * bytes no longer hash to it, or the file is gone: someone else saved it since
 * it was read.
 */
export function saveSuitV2(m: ManifestV2, expectedRawHash?: string): void {
  const file = suitFile(m.name);
  const doc = serializeManifestV2(m);
  // Refuse an in-memory manifest that would not load back.
  parseManifestV2(doc, "<memory>");
  const text = stringify(doc, { aliasDuplicateObjects: false });

  const dir = path.dirname(file);
  if (isLink(dir)) {
    throw new ManifestError(file, "", `suit '${m.name}' is a link; edit its target`);
  }
  refuseLinkedFile(file);
  fs.mkdirSync(dir, { recursive: true });
  withFileLock(file, () => {
    refuseLinkedFile(file);
    if (expectedRawHash !== undefined) refuseConcurrentEdit(m.name, file, expectedRawHash);
    // lstat, so a dir in the way also counts as an existing file.
    if (lstatOrNull(file) !== null) {
      let existing: SuitDoc;
      try {
        existing = loadFile(m.name, file);
      } catch (err) {
        throw new ManifestError(
          file,
          "",
          `refusing to overwrite: the existing manifest fails to parse (${(err as Error).message}); fix or move it first`,
        );
      }
      if (existing.readOnly) {
        throw new ManifestError(file, "version", "v1 manifests are read-only; migrate the suit to v2 first");
      }
    }
    const tmp = path.join(path.dirname(file), `.${MANIFEST}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  });
}

function isLink(p: string): boolean {
  return lstatOrNull(p)?.isSymbolicLink() === true;
}

/** Compare-and-set: the file's current bytes must hash to what the caller read. */
function refuseConcurrentEdit(name: string, file: string, expectedRawHash: string): void {
  let current: string | null;
  try {
    current = sha256Hex(fs.readFileSync(file));
  } catch (err) {
    // Gone, or a dir in the way: either way not the file the caller read.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EISDIR") throw err;
    current = null;
  }
  if (current !== expectedRawHash) {
    throw new ManifestError(file, "", `suit '${name}' changed since it was read; load it again and redo the edit`);
  }
}

function refuseLinkedFile(file: string): void {
  if (isLink(file)) {
    throw new ManifestError(file, "", `${MANIFEST} is a symlink; edit its target`);
  }
}
