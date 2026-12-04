/**
 * Snapshots (plan Task 17): the reviewed, read-only copy of a suit's kept
 * trees plus its approved body, published under a content digest. Every
 * build and launch uses a snapshot, never the live library entry.
 *
 * Layout: `<snapshotsDir>/<suit>/<id>/snapshot.json` (canonical body) and
 * `trees/<kind>/<name>/…` (or `trees/<kind>/<name>.md` for the single-file
 * form). `digest = digestOf({ body, trees: <key → treeHash> })`, `id` is its
 * first 16 hex digits. Modes are covered only through `TreeEntry.mode` (the
 * exec bit) inside the tree hashes (C22).
 *
 * A published directory is never removed or replaced (principle 5): a
 * different or corrupt copy already at the target id is refused.
 */

import fs from "node:fs";
import path from "node:path";
import { canonicalJson, digestOf } from "./hash.js";
import { snapshotsDir } from "./home.js";
import { checkName, type FileKind, type Harness } from "./manifest/types.js";
import { nativeHookElements } from "./native-hooks.js";
import { makeWritableRecursive, publishDir } from "./publish.js";
import type { Snapshot, SnapshotBody, SnapshotRef } from "./snapshot-types.js";
import { discardStage, type Stage } from "./stage.js";
import { treeHash, walkTree } from "./tree.js";

export type { Snapshot, SnapshotBody, SnapshotRef } from "./snapshot-types.js";

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];
const BODY_FILE = "snapshot.json";
const TREES_DIR = "trees";

/** A snapshot on disk doesn't match its ref. Names a path, never file contents. */
export class SnapshotTamperError extends Error {
  constructor(
    public ref: SnapshotRef,
    public path: string,
    reason: string,
  ) {
    super(`snapshot ${ref.suit}/${ref.id}: ${path}: ${reason}`);
    this.name = "SnapshotTamperError";
  }
}

/** Raised inside the directory read; turned into `SnapshotTamperError` by the caller. */
class DirProblem extends Error {
  constructor(
    public rel: string,
    public reason: string,
  ) {
    super(`${rel}: ${reason}`);
  }
}

interface DirContents {
  body: SnapshotBody;
  trees: Snapshot["trees"];
  digest: string;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function readBody(file: string): SnapshotBody {
  const st = lstatOrNull(file);
  if (st === null) throw new DirProblem(BODY_FILE, "is missing");
  if (!st.isFile()) throw new DirProblem(BODY_FILE, "is not a regular file");
  let raw: string;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new DirProblem(BODY_FILE, "is not a regular file");
    raw = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser's message can quote the bytes; never repeat them.
    throw new DirProblem(BODY_FILE, "is not valid JSON");
  }
  let canonical: string;
  try {
    canonical = canonicalJson(parsed);
  } catch {
    throw new DirProblem(BODY_FILE, "is not canonical JSON");
  }
  if (canonical !== raw) throw new DirProblem(BODY_FILE, "is not canonical JSON");
  return parsed as SnapshotBody;
}

/**
 * Reads a snapshot directory and recomputes its digest from disk. Every
 * entry is lstat'ed: a link where a directory or file belongs, or any entry
 * the layout doesn't name, is a `DirProblem`. Tree contents go through
 * `walkTree`, which records inner links and refuses links that leave.
 */
function readSnapshotDir(dir: string): DirContents {
  const top = lstatOrNull(dir);
  if (top === null) throw new DirProblem(".", "is missing");
  if (!top.isDirectory()) throw new DirProblem(".", "is not a directory");
  for (const name of fs.readdirSync(dir)) {
    if (name !== BODY_FILE && name !== TREES_DIR) throw new DirProblem(name, "is not part of a snapshot");
  }
  const body = readBody(path.join(dir, BODY_FILE));

  const treesRoot = path.join(dir, TREES_DIR);
  const tst = lstatOrNull(treesRoot);
  if (tst === null) throw new DirProblem(TREES_DIR, "is missing");
  if (!tst.isDirectory()) throw new DirProblem(TREES_DIR, "is not a directory");
  const trees: Snapshot["trees"] = Object.create(null);
  const hashes: Record<string, string> = Object.create(null);
  for (const kindName of fs.readdirSync(treesRoot).sort()) {
    const kindRel = `${TREES_DIR}/${kindName}`;
    if (!(FILE_KINDS as readonly string[]).includes(kindName)) throw new DirProblem(kindRel, "is not a component kind");
    const kind = kindName as FileKind;
    const kindDir = path.join(treesRoot, kind);
    if (!fs.lstatSync(kindDir).isDirectory()) throw new DirProblem(kindRel, "is not a directory");
    const names = fs.readdirSync(kindDir).sort();
    if (names.length === 0) throw new DirProblem(kindRel, "is empty");
    for (const entry of names) {
      const rel = `${kindRel}/${entry}`;
      const root = path.join(kindDir, entry);
      const st = fs.lstatSync(root);
      let name: string;
      if (st.isDirectory()) name = entry;
      else if (st.isFile() && entry.endsWith(".md")) name = entry.slice(0, -".md".length);
      else throw new DirProblem(rel, "is not a component tree");
      const key = `${kind}:${name}`;
      if (key in hashes) throw new DirProblem(rel, `is a second tree for ${key}`);
      let hash: string;
      try {
        hash = treeHash(walkTree(root, st.isFile() ? { logicalName: entry } : {}));
      } catch (err) {
        throw new DirProblem(rel, `can't be walked (${err instanceof Error ? err.message : String(err)})`);
      }
      hashes[key] = hash;
      trees[key] = { kind, name, root, hash };
    }
  }
  return { body, trees, digest: digestOf({ body, trees: hashes }) };
}

function removeTmp(dir: string): void {
  makeWritableRecursive(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * The content digest a snapshot of `body` with the staged trees named in
 * `keepTrees` gets: `digestOf({ body, trees: <key → treeHash> })`, keys
 * sorted and de-duplicated. Throws on a key the stage doesn't have.
 */
export function snapshotDigest(stage: Stage, body: SnapshotBody, keepTrees: string[]): string {
  const hashes: Record<string, string> = Object.create(null);
  for (const key of [...new Set(keepTrees)].sort()) {
    if (!Object.hasOwn(stage.trees, key)) throw new Error(`${key}: not a staged tree`);
    hashes[key] = stage.trees[key].hash;
  }
  return digestOf({ body, trees: hashes });
}

/**
 * Publishes `approved` with the staged trees named in `keepTrees`
 * (`<kind>:<name>` keys) as a read-only snapshot, and returns its ref.
 * Consumes the stage: it is discarded whether publication succeeds or not.
 *
 * Throws on a key the stage doesn't have, on `hookIds` that aren't
 * parallel to `manifest.hooks` or don't come from the stage (C11), on
 * `xHookIds` not parallel to the native hooks, when the
 * moved trees no longer match the digest, and (`PublishError`) when a
 * different or corrupt copy already sits at the target id.
 */
export function publishSnapshot(stage: Stage, approved: SnapshotBody, keepTrees: string[]): SnapshotRef {
  try {
    if (approved.hookIds.length !== approved.manifest.hooks.length) {
      throw new Error(`snapshot body: hookIds has ${approved.hookIds.length} ids for ${approved.manifest.hooks.length} hooks`);
    }
    for (const id of approved.hookIds) {
      if (!stage.hookIds.includes(id)) throw new Error(`snapshot body: hookIds names '${id}', which the stage doesn't have`);
    }
    for (const h of Object.keys(approved.xHookIds) as Harness[]) {
      const n = nativeHookElements(approved.manifest.x[h]?.hooks).length;
      const ids = approved.xHookIds[h]!;
      if (ids.length !== n) throw new Error(`snapshot body: xHookIds has ${ids.length} ids for ${n} x-${h} hooks`);
    }
    const keys = [...new Set(keepTrees)].sort();
    const digest = snapshotDigest(stage, approved, keys);
    const ref: SnapshotRef = { suit: stage.suit, id: digest.slice(0, 16), digest };

    const suitDir = path.join(snapshotsDir(), stage.suit);
    fs.mkdirSync(suitDir, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(suitDir, ".tmp-"));
    try {
      fs.mkdirSync(path.join(tmp, TREES_DIR));
      for (const key of keys) {
        const t = stage.trees[key];
        const kindDir = path.join(tmp, TREES_DIR, t.kind);
        fs.mkdirSync(kindDir, { recursive: true });
        fs.renameSync(t.root, path.join(kindDir, path.basename(t.root)));
      }
      fs.writeFileSync(path.join(tmp, BODY_FILE), canonicalJson(approved), { flag: "wx", mode: 0o644 });
      // The staged bytes could have changed since they were hashed.
      if (readSnapshotDir(tmp).digest !== digest) throw new Error(`snapshot ${ref.suit}/${ref.id}: the staged trees changed before publication`);
    } catch (err) {
      removeTmp(tmp);
      throw err;
    }
    publishDir(tmp, path.join(suitDir, ref.id), (dest) => {
      try {
        return readSnapshotDir(dest).digest === digest;
      } catch {
        return false;
      }
    });
    return ref;
  } finally {
    discardStage(stage);
  }
}

/**
 * Loads the snapshot `ref` names and recomputes its digest from disk. A
 * missing, changed, added or removed file, a changed exec bit, a link where
 * the layout has none, or a digest mismatch throws `SnapshotTamperError`.
 */
export function loadSnapshot(ref: SnapshotRef): Snapshot {
  try {
    checkName(ref.suit, "suit", "snapshot ref");
  } catch {
    throw new SnapshotTamperError(ref, "<ref>", "suit is not a valid name");
  }
  if (!/^[0-9a-f]{64}$/.test(ref.digest) || ref.id !== ref.digest.slice(0, 16)) {
    throw new SnapshotTamperError(ref, "<ref>", "id doesn't match the digest");
  }
  const dir = path.join(snapshotsDir(), ref.suit, ref.id);
  let contents: DirContents;
  try {
    contents = readSnapshotDir(dir);
  } catch (err) {
    if (err instanceof DirProblem) throw new SnapshotTamperError(ref, err.rel, err.reason);
    throw err;
  }
  if (contents.digest !== ref.digest) throw new SnapshotTamperError(ref, ".", "content digest doesn't match");
  return { ref: { ...ref }, body: contents.body, trees: contents.trees };
}
