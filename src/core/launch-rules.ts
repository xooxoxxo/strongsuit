/**
 * The launch rules every MCP server and hook must meet, shared by staging
 * (review, final-review rulings #2 and #5b) and by `build.ts`, which keeps
 * them as a backstop:
 *
 * - no reserved `${STRONGSUIT_…}` name in any string the owner launches with;
 * - an MCP server's cwd is absolute, has no `..`, and is either inside one
 *   of the suit's trees or outside strongsuit's home;
 * - every absolute or `~/` argv word (or `--opt=<path>` value) and env value
 *   is either inside one of the suit's trees (launch takes it from the
 *   artifact) or outside strongsuit's home (left unchanged); anywhere else
 *   under the home (the rest of the library, the dependency store, suits,
 *   snapshots…) is refused, because it would run live, unreviewed bytes;
 * - at most one npm package, and a `--` after the package only where the
 *   runner's handling of it is known;
 * - no secret reference (`${ENV}`, `${keychain:…}`) in a server's command,
 *   args or cwd, and no `${keychain:…}` in a hook line: a secret is
 *   delivered only through a server's env (pending question 1). Any other
 *   `${…}` in a hook line is the shell's own expansion (ruling R19).
 *
 * At review a failing MCP server or optional hook is held inactive with the
 * reason; a failing required hook refuses the stage (principle 7).
 */

import type { DepRecord } from "./deps/detect.js";
import { defaultStrongsuitCache, defaultStrongsuitHome, libraryDir, strongsuitCache, strongsuitHome } from "./home.js";
import type { FileKind, McpServerV2 } from "./manifest/types.js";
import { parseSecretRefs } from "./manifest/secrets.js";
import { expandHome, ownedForms, placePath, placeUnder } from "./owned-path.js";

/** Every `${STRONGSUIT_…}` name is reserved for strongsuit's own placeholders. */
export const RESERVED = "${STRONGSUIT_";

/** Why an MCP server with a secret reference in its command, args or cwd is inactive. */
export const SECRET_IN_COMMAND = "move secret references to env: they can't be delivered in command, args or cwd";

/** Why a hook line with a secret reference is refused (a required hook) or inactive (an optional one). */
export const SECRET_IN_HOOK = "a hook command can't hold a secret reference: secrets are delivered only through an MCP server's env";

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];

/**
 * Where a path value really is: inside a suit-tree-shaped library path
 * (`<library>/<kind>/<name>/…`), elsewhere in the library or the home, or
 * outside. A single-file component (`<kind>/<name>.md`) is not a tree
 * directory, so a path to one counts as "elsewhere in the library".
 */
export type Place = { tree: string; sub: string[] } | { owned: "library" | "home" | "cache" } | { outside: string };

/**
 * Places `value` (absolute or `~/…`) by where it really is (owned-path.ts:
 * `~/` expanded, `..` refused, links and case resolved). Throws, naming it
 * as `what`, when it is relative, has `..`, or can't be resolved.
 */
export function placeValue(what: string, value: string): Place {
  const placed = placePath(value, what);
  const lib = placeUnder(ownedForms([libraryDir()]), placed);
  if (lib !== undefined) {
    const [kind, name, ...sub] = lib.segments;
    const k = FILE_KINDS.find((f) => kind !== undefined && f === kind.toLowerCase());
    return k !== undefined && name !== undefined ? { tree: `${k}:${name}`, sub } : { owned: "library" };
  }
  if (placeUnder(ownedForms([strongsuitHome(), defaultStrongsuitHome()]), placed) !== undefined) return { owned: "home" };
  // The cache (D7: outside the home by default), current and default, is strongsuit's too.
  if (placeUnder(ownedForms([strongsuitCache(), defaultStrongsuitCache()]), placed) !== undefined) return { owned: "cache" };
  return { outside: placed.abs };
}

/** True when `v` is a path value the rules place: absolute or `~/…`. */
export function isPathValue(v: string): boolean {
  return expandHome(v) !== undefined;
}

/** The path inside a word: the word itself, or the value of `--opt=<path>` (with its prefix). */
export function pathInWord(word: string): { prefix: string; value: string } | undefined {
  if (isPathValue(word)) return { prefix: "", value: word };
  const eq = word.indexOf("=");
  if (word.startsWith("-") && eq > 0 && isPathValue(word.slice(eq + 1))) return { prefix: word.slice(0, eq + 1), value: word.slice(eq + 1) };
  return undefined;
}

/** The program name: basename without a Windows suffix. */
export function programName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command;
  return base.replace(/\.(exe|cmd|bat)$/i, "");
}

/**
 * What a package runner does with a `--` right after the program it names
 * (checked against npm 10.9, pnpm 11.25 and uv 0.13): `npm exec`/`npm x`
 * drop it, unless a `--` came before the package; npx, pnpm dlx, uvx and
 * `uv tool run` pass it to the program. bunx, `bun x` and `pipx run` weren't
 * checked, so a `--` there is refused rather than guessed.
 */
function dashDash(words: string[]): "drop" | "keep" | "unknown" {
  const name = programName(words[0] ?? "");
  if (name === "npm" && (words[1] === "exec" || words[1] === "x")) return "drop";
  if (name === "npx" || name === "uvx" || (name === "pnpm" && words[1] === "dlx") || (name === "uv" && words[1] === "tool")) return "keep";
  return "unknown";
}

/**
 * How many leading words (the runner and its own arguments, up to and
 * including the program token) a prefetched package replaces, plus a `--`
 * right after the token where the runner drops it.
 */
export function runnerWords(owner: string, words: string[], pkg: DepRecord): number {
  const token = pkg.bin ?? pkg.spec;
  const at = words.indexOf(token, 1);
  if (at < 0) throw new Error(`${owner}: can't find '${token}' in its command to run the prefetched copy`);
  if (words[at + 1] !== "--") return at + 1;
  const rule = dashDash(words);
  if (rule === "unknown") throw new Error(`${owner}: can't tell whether ${programName(words[0])} passes the '--' after '${token}' to the program; remove it`);
  const dashBefore = words.slice(1, at).includes("--");
  return rule === "drop" && !dashBefore ? at + 2 : at + 1;
}

/** The prefetched package an owner runs, if any. A package without a copy, or two npm packages, fail closed. */
export function packageOf(owner: string, deps: DepRecord[]): DepRecord | undefined {
  const pkgs = deps.filter((d) => (d.kind === "npm" || d.kind === "pypi") && d.addedFor === undefined);
  for (const d of pkgs) if (d.artifact === undefined) throw new Error(`${owner}: package '${d.spec}' has no prefetched copy`);
  if (pkgs.filter((d) => d.kind === "npm").length > 1) {
    throw new Error(`${owner}: runs more than one npm package (${pkgs.map((d) => d.spec).join(", ")}); can't tell which copy to run`);
  }
  return pkgs[0];
}

export interface Span {
  text: string;
  start: number;
  end: number;
}

/**
 * The words of a simple shell command with their source spans. Only the
 * syntax `detectHookDeps` accepts reaches here (an active hook); anything
 * else throws. `literal` reads an unquoted backslash as PowerShell does: as
 * itself.
 */
export function shellSpans(s: string, literal = false): Span[] {
  const out: Span[] = [];
  let text = "";
  let start = -1;
  const end = (i: number): void => {
    if (start >= 0) out.push({ text, start, end: i });
    text = "";
    start = -1;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === " " || c === "\t") {
      end(i);
      continue;
    }
    if (start < 0) start = i;
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      if (close < 0) throw new Error("unterminated quote");
      text += s.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === "\\" && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1])) j++;
        text += s[j];
      }
      if (j >= s.length) throw new Error("unterminated quote");
      i = j;
    } else if (c === "\\" && !literal) {
      if (i + 1 >= s.length) throw new Error("trailing backslash");
      text += s[++i];
    } else {
      text += c;
    }
  }
  end(s.length);
  return out;
}

/** What an owner launches with: an MCP server, or a hook's shell command line. */
export type LaunchTarget = { server: McpServerV2 } | { hook: string };

/** Throws when a string of `target` uses a reserved `${STRONGSUIT_…}` name; `at` names the owner in the message. */
export function refuseReservedIn(at: string, target: LaunchTarget): void {
  const check = (where: string, value: string): void => {
    if (value.includes(RESERVED)) throw new Error(`${where} uses the reserved name ${RESERVED}…}; rename it`);
  };
  if ("hook" in target) {
    check(`${at} command`, target.hook);
    return;
  }
  const s = target.server;
  if (s.transport === "stdio") {
    check(`${at} command`, s.command);
    s.args.forEach((a, i) => check(`${at} args[${i}]`, a));
    if (s.cwd !== undefined) check(`${at} cwd`, s.cwd);
    for (const k of Object.keys(s.env)) check(`${at} env ${k}`, s.env[k]);
  } else {
    check(`${at} url`, s.url);
    for (const k of Object.keys(s.headers)) check(`${at} header ${k}`, s.headers[k]);
  }
}

/** One path value an owner launches with, and how a message names it. */
export interface PathValue {
  what: string;
  value: string;
}

/**
 * Every absolute or `~/` value `target` launches with, except a server's cwd:
 * the command and each argument (or the value of `--opt=<path>`) and each
 * env value of a stdio server; each word of a hook's command line. Throws
 * when a hook line can't be split into words.
 */
export function pathValues(target: LaunchTarget): PathValue[] {
  const out: PathValue[] = [];
  const word = (what: string, w: string): void => {
    const p = pathInWord(w);
    if (p !== undefined) out.push({ what, value: p.value });
  };
  if ("hook" in target) {
    shellSpans(target.hook).forEach((w, i) => word(`word ${i}`, w.text));
    return out;
  }
  const s = target.server;
  if (s.transport !== "stdio") return out;
  word("command", s.command);
  s.args.forEach((a, i) => word(`args[${i}]`, a));
  for (const k of Object.keys(s.env)) if (isPathValue(s.env[k])) out.push({ what: `env ${k}`, value: s.env[k] });
  return out;
}

/** The suit tree key in `treeKeys` equal to `key` ignoring case (layers fold name case), if any. */
export function foldedKey(keys: string[], key: string): string | undefined {
  if (keys.includes(key)) return key;
  const folded = key.toLowerCase();
  return keys.find((k) => k.toLowerCase() === folded);
}

/** True when `value` holds a secret reference; a malformed `${…}` counts as one (fail closed). */
function holdsSecretRef(value: string): boolean {
  try {
    return parseSecretRefs(value).length > 0;
  } catch {
    return true;
  }
}

/** A `${keychain:…}` reference, well-formed or not: strongsuit can't deliver it into a hook line. */
const KEYCHAIN_REF = /\$\{keychain:/;

/**
 * Why `target` can't carry its secret references, or undefined. An MCP
 * server's env and a remote server's headers and url may. In a hook line
 * only `${keychain:…}` counts: `${NAME}` and `${VAR:-x}` are shell text the
 * shell expands from the session env (ruling R19).
 */
function secretProblem(target: LaunchTarget): string | undefined {
  if ("hook" in target) return KEYCHAIN_REF.test(target.hook) ? SECRET_IN_HOOK : undefined;
  const s = target.server;
  if (s.transport !== "stdio") return undefined;
  const values = [s.command, ...s.args, ...(s.cwd === undefined ? [] : [s.cwd])];
  return values.some(holdsSecretRef) ? SECRET_IN_COMMAND : undefined;
}

const SCRIPT_EXT = /\.(m?js|cjs|m?ts|cts|jsx|tsx|py|rb|pl|php|sh|bash|zsh|fish|lua|ps1)$/i;
/** A URL or module specifier (`https:`, `npm:`), not a path. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;

/**
 * Review notes for an MCP server's arguments (D5). They are printed under the
 * item and never refuse it:
 * - a relative path argument (it has a `/` or a script extension, and isn't
 *   an option, a package `@scope/…` or a URL) with no `cwd`;
 * - an absolute or `~/` path (alone or after `--opt=`) that `placeValue`
 *   puts outside strongsuit's home: its content isn't pinned.
 * A value the launch rules refuse (`..`, inside the home) is theirs to report.
 */
export function commandNotes(_command: string, args: string[], cwd: string | undefined): string[] {
  const notes: string[] = [];
  for (const a of args) {
    const p = pathInWord(a);
    if (p !== undefined) {
      let place: Place;
      try {
        place = placeValue(`'${p.value}'`, p.value);
      } catch {
        continue;
      }
      if ("outside" in place) notes.push(`'${p.value}' is outside the suit: its content isn't pinned`);
      continue;
    }
    if (cwd !== undefined || a.startsWith("-") || a.startsWith("@") || SCHEME.test(a)) continue;
    if (a.includes("/") || SCRIPT_EXT.test(a)) notes.push(`'${a}' is relative: it resolves against the session's working directory`);
  }
  return notes;
}

/** Why a placed value can't launch, or undefined. `what` names it. */
export function placeProblem(what: string, place: Place, treeKeys: string[]): string | undefined {
  if ("tree" in place) {
    return foldedKey(treeKeys, place.tree) === undefined ? `${what} is in ${place.tree}, which the suit doesn't have` : undefined;
  }
  if ("outside" in place) return undefined;
  if (place.owned === "library") return `${what} is in the library but outside the suit's trees`;
  return place.owned === "cache" ? `${what} is inside strongsuit's cache` : `${what} is inside the strongsuit home`;
}

/**
 * Why a hook line can't launch on Windows: which shell runs it isn't ours to
 * say, and Git Bash takes an unquoted backslash for an escape where PowerShell
 * takes it for a folder. A path into strongsuit written that way can't be
 * linked to what was reviewed, so it is refused.
 */
export function backslashProblem(target: LaunchTarget, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32" || !("hook" in target)) return undefined;
  // Word against word, by where it stands: the same text elsewhere proves nothing.
  const place = (s: Span): string => `${s.start}:${s.end}`;
  const asEscapes = new Map(shellSpans(target.hook).map((w) => [place(w), w.text]));
  for (const w of shellSpans(target.hook, true)) {
    const { text } = w;
    if (asEscapes.get(place(w)) === text) continue;
    const p = pathInWord(text.replaceAll("\\", "/"));
    if (p === undefined) continue;
    const what = `'${p.value}'`;
    if (!("outside" in placeValue(what, p.value))) return `${what} is written with backslashes, which shells read differently; write it with forward slashes, in quotes if it has spaces`;
  }
  return undefined;
}

/**
 * The shared validator (final-review ruling #2): why `owner` can't launch
 * from `target` with its dependency records `deps`, given the suit's tree
 * keys, or undefined. Never throws.
 */
export function launchProblem(
  owner: string,
  target: LaunchTarget,
  deps: DepRecord[],
  treeKeys: string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  try {
    refuseReservedIn(owner, target);
    const secret = secretProblem(target);
    if (secret !== undefined) return secret;
    if ("server" in target && target.server.transport === "stdio" && target.server.cwd !== undefined) {
      const what = `cwd '${target.server.cwd}'`;
      const problem = placeProblem(what, placeValue(what, target.server.cwd), treeKeys);
      if (problem !== undefined) return problem;
    }
    const backslashes = backslashProblem(target, platform);
    if (backslashes !== undefined) return backslashes;
    for (const v of pathValues(target)) {
      const what = `${v.what} '${v.value}'`;
      const problem = placeProblem(what, placeValue(what, v.value), treeKeys);
      if (problem !== undefined) return problem;
    }
    const pkg = packageOf(owner, deps);
    if (pkg !== undefined) {
      const s = "server" in target ? target.server : undefined;
      const words = s !== undefined ? (s.transport === "stdio" ? [s.command, ...s.args] : []) : shellSpans((target as { hook: string }).hook).map((w) => w.text);
      runnerWords(owner, words, pkg);
    }
    return undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Messages from the shared helpers start with the owner; the reason is recorded per owner already.
    return msg.startsWith(`${owner}: `) ? msg.slice(owner.length + 2) : msg.startsWith(`${owner} `) ? msg.slice(owner.length + 1) : msg;
  }
}
