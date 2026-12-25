/**
 * Where a path really is, for the checks that keep strongsuit's own files
 * (the library, the dependency store, the home) out of what a suit points at:
 * x-block strings (stage), an MCP server's cwd and every path value an
 * owner launches with (launch-rules.ts, at stage and build), and a host
 * program or script (dependency resolution).
 *
 * A path is placed by both its spelling and its real path: `~/` expanded,
 * `..` refused in an absolute value (a link before it can't be judged by
 * text), `realpathSync.native` of the value or of its longest existing
 * ancestor plus the rest, and comparison without case on darwin and win32.
 */

import fs from "node:fs";
import path from "node:path";
import { userHome } from "./home.js";

/** fs errors that mean "this string is not a path to anything". */
export const NOT_A_PATH_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL", "ELOOP", "EACCES"]);

/** Case-insensitive file systems by default: compare without case there (fails closed). */
export const FOLD_CASE = process.platform === "darwin" || process.platform === "win32";

const fold = (p: string): string => (FOLD_CASE ? p.toLowerCase() : p);

/** True when `p` is `dir` or below it; without case on darwin and win32. */
export function within(dir: string, p: string): boolean {
  const rel = path.relative(fold(dir), fold(p));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** `p`'s own segments below `dir` (`within(dir, p)` must hold), in `p`'s spelling. */
export function segmentsBelow(dir: string, p: string): string[] {
  const n = path.relative(fold(dir), fold(p)).split(path.sep).filter((s) => s !== "").length;
  return n === 0 ? [] : path.resolve(p).split(path.sep).filter((s) => s !== "").slice(-n);
}

/**
 * The real path of `p` (absolute), by the OS: `realpathSync.native` also fixes
 * letter case on a case-insensitive volume. When `p` doesn't exist, its
 * longest existing ancestor is resolved and the rest appended, so a missing
 * file behind a link still lands where the link points. A "not a path" error
 * moves up one level; any other error goes to `onError`. A component that is
 * a link the OS can't resolve goes to `onBroken`: where a broken link lands
 * can't be judged, and a write through it would create the target.
 */
export function realPathOf(p: string, onError: (code: string | undefined) => never, onBroken: () => never): string {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === undefined || !NOT_A_PATH_CODES.has(code)) onError(code);
      let link = false;
      try {
        link = fs.lstatSync(cur).isSymbolicLink();
      } catch (lerr) {
        const lcode = (lerr as NodeJS.ErrnoException).code;
        if (lcode === undefined || !NOT_A_PATH_CODES.has(lcode)) onError(lcode);
      }
      if (link) onBroken();
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** `~/x` → `<user home>/x`; an absolute path as is; anything else undefined. */
export function expandHome(v: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (v.startsWith("~/") || (platform === "win32" && v.startsWith("~\\"))) return `${userHome()}/${v.slice(2)}`;
  return path.isAbsolute(v) ? v : undefined;
}

/** True when a `..` segment appears anywhere in `p`. */
export function hasDotDot(p: string): boolean {
  return p.split(/[\\/]/).includes("..");
}

/** A path's two forms: as written (resolved, links kept) and real. */
export interface Placed {
  abs: string;
  real: string;
}

/**
 * Places `v`, which must be absolute or `~/…` and free of `..`; `what` names
 * it in the thrown message (never the fs error text, which could quote it).
 */
export function placePath(v: string, what: string): Placed {
  const raw = expandHome(v);
  if (raw === undefined) throw new Error(`${what} must be absolute`);
  if (hasDotDot(raw)) throw new Error(`${what} can't contain '..'; write the path without it`);
  const real = realPathOf(
    raw,
    (code) => {
      throw new Error(`${what} can't be resolved (${code ?? "unknown error"})`);
    },
    () => {
      throw new Error(`${what} goes through a broken link`);
    },
  );
  return { abs: path.resolve(raw), real };
}

/** Each dir as written and real, de-duplicated. Throws when one can't be resolved. */
export function ownedForms(dirs: string[]): string[] {
  const out = new Set<string>();
  for (const d of dirs) {
    const abs = path.resolve(d);
    out.add(abs);
    out.add(
      realPathOf(
        abs,
        (code) => {
          throw new Error(`can't resolve an owned directory (${code ?? "unknown error"})`);
        },
        () => {
          throw new Error("can't resolve an owned directory (broken link)");
        },
      ),
    );
  }
  return [...out];
}

/** The first of `forms` that holds `p`'s real path, else its written path, with `p`'s segments below it. */
export function placeUnder(forms: string[], p: Placed): { dir: string; segments: string[] } | undefined {
  for (const candidate of [p.real, p.abs]) {
    const dir = forms.find((f) => within(f, candidate));
    if (dir !== undefined) return { dir, segments: segmentsBelow(dir, candidate) };
  }
  return undefined;
}
