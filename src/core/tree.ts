/**
 * Complete-tree walk of a component. Review covers every entry this returns,
 * so the walk is a security boundary: it never follows a link out of the
 * root and never reads a host file. Paths are stored POSIX-style.
 */

import fs from "node:fs";
import path from "node:path";
import { digestOf, sha256Hex } from "./hash.js";

export interface TreeEntry {
  path: string;
  type: "file" | "symlink" | "dir";
  /** Files only: the exec bit, nothing else. */
  mode?: "644" | "755";
  sha256?: string;
  size?: number;
  /** Symlinks only: the link text as stored. */
  target?: string;
}

/** A tree entry (or the root) that can't be part of a reviewed tree. */
export class TreeError extends Error {
  constructor(
    public path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "TreeError";
  }
}

export interface WalkOptions {
  /** Entry name for a file root; default the root path's basename. */
  logicalName?: string;
  /**
   * Dependency copies only (plan Task 12): an absolute or escaping link is
   * recorded as a `symlink` entry, never followed, instead of refused.
   */
  recordExternalLinks?: boolean;
  /** For listing only: files carry their size and mode, are not read, and have no `sha256`. */
  sizeOnly?: boolean;
}

const toPosix = (p: string): string => (path.sep === "/" ? p : p.split(path.sep).join("/"));

/** True when `p` is `dir` or below it (both absolute and resolved). */
function within(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  // Segment-wise: a name like `..d` is inside; only a `..` segment leaves.
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Reads a regular file without following a link swapped in after lstat
 * (O_NOFOLLOW where the platform has it) and checks it is still a file.
 * O_NONBLOCK (POSIX) keeps a FIFO swapped in after lstat from blocking the
 * open; fstat then refuses it.
 */
function fileEntry(abs: string, rel: string, sizeOnly: boolean): TreeEntry {
  const nofollow = fs.constants.O_NOFOLLOW ?? 0;
  const nonblock = fs.constants.O_NONBLOCK ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | nofollow | nonblock);
  } catch (err) {
    throw new TreeError(rel, `can't be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new TreeError(rel, "changed type during the walk (not a regular file)");
    const mode = st.mode & 0o111 ? "755" : "644";
    if (sizeOnly) return { path: rel, type: "file", mode, size: st.size };
    const data = fs.readFileSync(fd);
    return {
      path: rel,
      type: "file",
      mode,
      sha256: sha256Hex(data),
      size: data.length,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Checks one inner link. A kept link is relative and resolves, without a
 * loop, to an existing entry inside the root that is not an ancestor of the
 * link. With `record`, an absolute or escaping link is accepted unfollowed;
 * a broken or looping inner link is refused either way. Returns the real
 * target of a kept inner link, or null for a recorded external one.
 */
function checkLink(realRoot: string, abs: string, rel: string, target: string, record: boolean): string | null {
  if (path.isAbsolute(target) || path.win32.isAbsolute(target)) {
    if (record) return null;
    throw new TreeError(rel, `link target '${target}' is absolute`);
  }
  if (!within(realRoot, path.resolve(path.dirname(abs), target))) {
    if (record) return null;
    throw new TreeError(rel, `link target '${target}' escapes the component`);
  }
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new TreeError(rel, `link target '${target}' is a loop`);
    if (code === "ENOENT" || code === "ENOTDIR") throw new TreeError(rel, `link target '${target}' is broken`);
    throw new TreeError(rel, `link target '${target}' can't be resolved (${code ?? String(err)})`);
  }
  if (!within(realRoot, real)) {
    // The lexical target is inside, but another link on the way leads out.
    if (record) return null;
    throw new TreeError(rel, `link target '${target}' escapes the component through another link`);
  }
  if (within(real, path.dirname(abs))) {
    throw new TreeError(rel, `link target '${target}' is a loop (it points at a directory containing the link)`);
  }
  return real;
}

/** A kept inner link whose real target is a directory. */
interface DirLink {
  rel: string;
  /** Real path of the link itself (its parent is real, the name is not followed). */
  at: string;
  real: string;
}

/**
 * Refuses a cycle of directory links (`a/x -> ../b`, `b/y -> ../a`). Each
 * link only targets a directory that doesn't contain it, but following one
 * reaches the next, and so on forever. Edge L -> M when M sits inside L's
 * target, so following L exposes M.
 */
function refuseDirLinkCycles(links: DirLink[]): void {
  const next = new Map<DirLink, DirLink[]>();
  for (const l of links) next.set(l, links.filter((m) => within(l.real, m.at)));
  const state = new Map<DirLink, 1 | 2>(); // 1 = on the current path, 2 = done
  const visit = (l: DirLink): void => {
    state.set(l, 1);
    for (const m of next.get(l) ?? []) {
      const s = state.get(m);
      if (s === 1) throw new TreeError(m.rel, `directory links form a cycle (${l.rel} -> ${m.rel} -> ...)`);
      if (s === undefined) visit(m);
    }
    state.set(l, 2);
  };
  for (const l of links) if (!state.has(l)) visit(l);
}

function walkDir(
  realRoot: string,
  dir: string,
  prefix: string,
  record: boolean,
  out: TreeEntry[],
  dirLinks: DirLink[],
  sizeOnly: boolean,
): void {
  for (const name of fs.readdirSync(dir).sort(byteOrder)) {
    const abs = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(abs);
      const real = checkLink(realRoot, abs, rel, target, record);
      if (real !== null && fs.statSync(real).isDirectory()) dirLinks.push({ rel, at: abs, real });
      out.push({ path: rel, type: "symlink", target: toPosix(target) });
    } else if (st.isDirectory()) {
      out.push({ path: rel, type: "dir" });
      walkDir(realRoot, abs, rel, record, out, dirLinks, sizeOnly);
    } else if (st.isFile()) {
      out.push(fileEntry(abs, rel, sizeOnly));
    } else {
      throw new TreeError(rel, "is a special file (not a regular file, directory or link)");
    }
  }
}

/**
 * Walks the complete tree at `root` (realpathed first). A directory root
 * yields every entry below it, sorted, depth-first; a file root yields one
 * file entry named `logicalName`. Links are recorded, never followed.
 */
export function walkTree(root: string, opts: WalkOptions = {}): TreeEntry[] {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch (err) {
    throw new TreeError(root, `can't be resolved (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
  }
  const st = fs.statSync(realRoot);
  const sizeOnly = opts.sizeOnly === true;
  if (st.isFile()) return [fileEntry(realRoot, opts.logicalName ?? path.basename(root), sizeOnly)];
  if (!st.isDirectory()) throw new TreeError(root, "is a special file (not a regular file or directory)");
  const out: TreeEntry[] = [];
  const dirLinks: DirLink[] = [];
  walkDir(realRoot, realRoot, "", opts.recordExternalLinks === true, out, dirLinks, sizeOnly);
  refuseDirLinkCycles(dirLinks);
  return out;
}

/** Digest of a tree, independent of entry order. */
export function treeHash(entries: TreeEntry[]): string {
  const sorted = entries.map((e) => ({ ...e })).sort((a, b) => byteOrder(a.path, b.path));
  return digestOf({ tree: 1, entries: sorted });
}
