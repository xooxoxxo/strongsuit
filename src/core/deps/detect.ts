/**
 * Dependency detection (spec gap 9; owner decisions Q1, Q2, Q4; D5).
 *
 * D5: strongsuit approves the exact command as text and analyses only what
 * it must fetch or place. Every consumer (an MCP server or a hook
 * occurrence) gets records for its first word only:
 *
 * - a package runner (`npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`,
 *   `uvx`, `uv tool run`, `pipx run`, `docker run`, `podman run`): the
 *   packages or image it fetches, parsed up to the first positional;
 * - an absolute or `~/` program inside a suit tree: no record, because the
 *   tree hash approves it and `build` takes it from the artifact;
 * - anything else: one `host` record for the program, approved by path (Q2).
 *
 * Nothing past the first word is analysed: `env FOO=1 node x` is host `env`
 * plus its text. Restrictions fail closed: a runner form the parser can't
 * follow, or a program path that can't be placed, is `unknown-form` with a
 * reason, and the consumer stays inactive. Placing a path reads the file
 * system (`placeValue`); nothing here touches the network or a process.
 */

import path from "node:path";
import { isPathValue, placeValue, shellSpans, type Span } from "../launch-rules.js";
import { expandHome } from "../owned-path.js";

export type DepKind = "npm" | "pypi" | "oci" | "host";

export interface DepRecord {
  /** `dep:<owner>:<kind>:<spec>`, unique within one owner. */
  key: string;
  /** `"mcp:<server>"` or `"hook:<occurrence id>"`. */
  owner: string;
  kind: DepKind;
  spec: string;
  name?: string;
  version?: string;
  digest?: string;
  /** npm/pypi: the executable named on the command line, if any. */
  bin?: string;
  /**
   * `floating`: the manifest names no exact version (none, `@latest` or a
   * range); review resolves it (D2). After prefetch it is `pinned` with
   * `version` set and `floating` kept.
   */
  status: "pinned" | "floating" | "unpinned" | "unknown-form";
  /** The manifest named no exact version: review may move the pin (`--update`). */
  floating?: true;
  reason?: string;
  // Filled by Task 12:
  /** Prefetched copy at depsDir()/<id>; entry = executable path inside it. */
  artifact?: { id: string; treeHash: string; entry: string };
  /** The full dependency set, sorted by name. */
  closure?: { name: string; version: string; integrity: string; publishedAt: string }[];
  /** Reviewed with --allow-young-deps. */
  ageOverride?: boolean;
  /**
   * A repair fetched the recorded version again and got a different
   * dependency set: `name@version` lines added and removed. Shown in the
   * review detail, so the change needs a confirmation.
   */
  closureChange?: { added: string[]; removed: string[] };
  /** host: realpath. The approval key of a host program (Q2). */
  resolvedPath?: string;
  /**
   * host: the absolute path it was found at on PATH, or the absolute command
   * as written, without resolving links. Launch runs this path: a venv's
   * `python` link, a multicall binary or a shim depends on the path it was
   * started by. Absent on the interpreter of a pypi environment, which is
   * never launched directly.
   */
  launchPath?: string;
  /**
   * A record added at prefetch (the pypi interpreter): the key of the record
   * it belongs to. Check mode carries it over when that record is reused.
   */
  addedFor?: string;
}

/** `docker|podman run` options that take a value (the next token unless written `--flag=value`). */
export const RUN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e", "--env", "--env-file", "-v", "--volume", "--mount", "-p", "--publish", "--name", "--network",
  "-u", "--user", "-w", "--workdir", "--entrypoint", "--platform", "-l", "--label", "--add-host",
  "--cap-add", "--cap-drop", "--device", "--dns", "--hostname", "--ipc", "--pid", "--restart",
  "--runtime", "--security-opt", "--shm-size", "--tmpfs", "--ulimit", "-m", "--memory", "--cpus",
]);

/** `docker|podman run` options that take no value. Short groups of `i t d P` (`-it`) count too. */
const RUN_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "--rm", "--init", "--interactive", "--tty", "--detach", "--privileged", "--read-only",
  "--publish-all", "--no-healthcheck",
]);

const EXACT_SEMVER = /^\d+\.\d+\.\d+(-[\w.]+)?(\+[\w.]+)?$/;
const EXACT_PEP440 = /^\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?(\.dev\d+)?$/;
const NPM_SPEC = /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)(?:@(.*))?$/i;
// Extras allow a plain space only: a newline would start another line of requirements.in.
const PYPI_SPEC = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[A-Za-z0-9._, -]*\])?(.*)$/;
const OCI_DIGEST = /^sha256:[0-9a-f]{64}$/;
/** An npm range: digits, `x`/`*` wildcards, comparators, `||` and hyphen ranges (spaces only, no other whitespace). */
const NPM_RANGE = /^[0-9xX*^~<>=|. -]+$/;
/** One PEP 440 version clause, e.g. `>=1.0` or `==1.*`. */
const PEP440_CLAUSE = /^ *(~=|===?|!=|<=|>=|<|>) *[A-Za-z0-9.*+!]+ *$/;
export const OCI_TAG_ONLY = "pin the image by digest (image@sha256:…); tag resolution comes later";

const CANT_SEE = "can't see what this runs";
const RELATIVE_COMMAND = "relative command path; set cwd or use an absolute path";
export const PACKAGE_IN_LINE = "can't find the package in this shell line; write it as a plain command";

type Extra = Partial<Pick<DepRecord, "name" | "version" | "digest" | "bin" | "reason">>;

function record(owner: string, kind: DepKind, spec: string, status: DepRecord["status"], extra: Extra = {}): DepRecord {
  const r: DepRecord = { key: `dep:${owner}:${kind}:${spec}`, owner, kind, spec, status };
  if (status === "floating") r.floating = true;
  // C16: absent optionals are omitted, never set to undefined.
  if (extra.name !== undefined) r.name = extra.name;
  if (extra.version !== undefined) r.version = extra.version;
  if (extra.digest !== undefined) r.digest = extra.digest;
  if (extra.bin !== undefined) r.bin = extra.bin;
  if (extra.reason !== undefined) r.reason = extra.reason;
  return r;
}

/** The program name: basename without a Windows suffix. */
function programName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command;
  return base.replace(/\.(exe|cmd|bat)$/i, "");
}

function dedupe(records: DepRecord[]): DepRecord[] {
  const seen = new Set<string>();
  return records.filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)));
}

// ---------------------------------------------------------------- npm

const NPM_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "-y", "--yes", "--no", "--no-install", "-q", "--quiet", "-s", "--silent",
  "--ignore-existing", "--prefer-offline", "--prefer-online", "--offline", "--bun",
]);

function npmRecord(owner: string, spec: string, bin?: string): DepRecord {
  const m = NPM_SPEC.exec(spec);
  if (!m) {
    return record(owner, "npm", spec, "unknown-form", { bin, reason: `'${spec}' is not a registry package; use <name>@<version>` });
  }
  const [, name, version] = m;
  if (version !== undefined && EXACT_SEMVER.test(version)) return record(owner, "npm", spec, "pinned", { name, version, bin });
  if (version === undefined || version === "latest" || (NPM_RANGE.test(version) && /[0-9xX*]/.test(version))) {
    return record(owner, "npm", spec, "floating", { name, bin });
  }
  return record(owner, "npm", spec, "unpinned", { name, bin, reason: `no exact version (got '${version ?? spec}')` });
}

/**
 * `optionsAnywhere`: `npm exec` reads options after the package too, unless
 * `--` comes first, so such a token can't be left to the command.
 */
function npmRunner(owner: string, runner: string, args: string[], optionsAnywhere = false): DepRecord[] {
  const unknown = (reason: string) => [record(owner, "npm", runner, "unknown-form", { reason })];
  const packages: string[] = [];
  let positional: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === "--") {
      positional = args[i + 1];
      break;
    }
    if (t === "-p" || t === "--package") {
      const v = args[++i];
      if (v === undefined) return unknown(`${t} needs a value`);
      packages.push(v);
      continue;
    }
    if (t.startsWith("--package=")) {
      packages.push(t.slice("--package=".length));
      continue;
    }
    if (t.startsWith("-")) {
      if (NPM_BOOL_FLAGS.has(t)) continue;
      return unknown(`unknown option '${t}' for ${runner}; ${CANT_SEE}`);
    }
    positional = t;
    if (optionsAnywhere) {
      for (const later of args.slice(i + 1)) {
        if (later === "--") break;
        if (later.startsWith("-")) {
          return unknown(`${runner} reads '${later}' after the package as its own option; put -- before the command's arguments`);
        }
      }
    }
    break;
  }
  if (packages.length > 0) return packages.map((p) => npmRecord(owner, p, positional));
  if (positional === undefined) return unknown(`${runner} names no package`);
  return [npmRecord(owner, positional)];
}

// ---------------------------------------------------------------- pypi

const PYPI_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "-q", "--quiet", "-v", "--verbose", "--isolated", "--offline", "--no-cache", "-n", "--refresh",
  "--no-progress", "--no-config", "--native-tls", "--managed-python", "--no-managed-python",
  "--no-python-downloads",
]);
/** Options whose value picks the interpreter; Task 12 records the interpreter at prefetch. */
const PYPI_PYTHON_FLAGS: ReadonlySet<string> = new Set(["--python", "-p"]);
/** `--from` (uv) and `--spec` (pipx) name the package when the positional is the command. */
const PYPI_FROM_FLAGS: ReadonlySet<string> = new Set(["--from", "--spec"]);

function pypiRecord(owner: string, spec: string, bin?: string): DepRecord {
  const notRegistry = () =>
    record(owner, "pypi", spec, "unknown-form", { bin, reason: `'${spec}' is not a registry package; use <name>==<version>` });
  const m = PYPI_SPEC.exec(spec);
  if (!m) return notRegistry();
  const name = m[1];
  const rest = m[3].trim();
  let version: string;
  const floating = () => record(owner, "pypi", spec, "floating", { name, bin });
  if (rest === "") return floating();
  if (rest.startsWith("==") && EXACT_PEP440.test(rest.slice(2).trim())) version = rest.slice(2);
  else if (rest.startsWith("@")) version = rest.slice(1);
  else if (/^[<>=!~]/.test(rest)) {
    if (/[:/]/.test(rest)) return notRegistry();
    if (rest.split(",").every((c) => PEP440_CLAUSE.test(c))) return floating();
    return record(owner, "pypi", spec, "unpinned", { name, bin, reason: `no exact version (got '${rest}')` });
  } else return notRegistry();
  version = version.trim();
  if (version === "latest") return floating();
  if (/[:/]/.test(version)) return notRegistry();
  if (EXACT_PEP440.test(version)) return record(owner, "pypi", spec, "pinned", { name, version, bin });
  return record(owner, "pypi", spec, "unpinned", { name, bin, reason: `no exact version (got '${version}')` });
}

function pypiRunner(owner: string, runner: string, args: string[]): DepRecord[] {
  const unknown = (reason: string) => [record(owner, "pypi", runner, "unknown-form", { reason })];
  let from: string | undefined;
  const withs: string[] = [];
  let positional: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === "--") {
      positional = args[i + 1];
      break;
    }
    if (!t.startsWith("-")) {
      positional = t;
      break;
    }
    const eq = t.startsWith("--") ? t.indexOf("=") : -1;
    const flag = eq > 0 ? t.slice(0, eq) : t;
    const takesValue = PYPI_FROM_FLAGS.has(flag) || flag === "--with" || PYPI_PYTHON_FLAGS.has(flag);
    if (!takesValue) {
      if (eq < 0 && PYPI_BOOL_FLAGS.has(t)) continue;
      return unknown(`unknown option '${flag}' for ${runner}; ${CANT_SEE}`);
    }
    const value = eq > 0 ? t.slice(eq + 1) : args[++i];
    if (value === undefined) return unknown(`${flag} needs a value`);
    if (PYPI_FROM_FLAGS.has(flag)) from = value;
    else if (flag === "--with") withs.push(...value.split(",").map((s) => s.trim()).filter((s) => s !== ""));
  }
  let main: DepRecord;
  if (from !== undefined) {
    if (positional === undefined) return unknown(`${runner} names no command to run from '${from}'`);
    main = pypiRecord(owner, from, positional);
  } else {
    if (positional === undefined) return unknown(`${runner} names no package`);
    main = pypiRecord(owner, positional);
  }
  return [main, ...withs.map((w) => pypiRecord(owner, w))];
}

// ---------------------------------------------------------------- oci

function ociRecord(owner: string, image: string): DepRecord {
  const at = image.indexOf("@");
  const ref = at >= 0 ? image.slice(0, at) : image;
  const digest = at >= 0 ? image.slice(at + 1) : undefined;
  const colon = ref.lastIndexOf(":");
  const hasTag = colon > ref.lastIndexOf("/");
  const name = hasTag ? ref.slice(0, colon) : ref;
  const version = hasTag ? ref.slice(colon + 1) : undefined;
  if (name === "") return record(owner, "oci", image, "unknown-form", { reason: `'${image}' names no image` });
  if (digest !== undefined && OCI_DIGEST.test(digest)) return record(owner, "oci", image, "pinned", { name, version, digest });
  return record(owner, "oci", image, "unpinned", { name, version, reason: OCI_TAG_ONLY });
}

function containerRun(owner: string, runner: string, args: string[]): DepRecord[] {
  const unknown = (reason: string) => [record(owner, "oci", runner, "unknown-form", { reason })];
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === "--") {
      const image = args[i + 1];
      return image === undefined ? unknown(`${runner} names no image`) : [ociRecord(owner, image)];
    }
    if (!t.startsWith("-")) return [ociRecord(owner, t)];
    const eq = t.startsWith("--") ? t.indexOf("=") : -1;
    const flag = eq > 0 ? t.slice(0, eq) : t;
    if (RUN_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && args[++i] === undefined) return unknown(`${flag} needs a value`);
      continue;
    }
    if (eq < 0 && (RUN_BOOL_FLAGS.has(t) || /^-[itdP]+$/.test(t))) continue;
    return unknown(`unknown option '${flag}' for ${runner}; ${CANT_SEE}`);
  }
  return unknown(`${runner} names no image`);
}

// ---------------------------------------------------------------- entry points

/**
 * The package runner `words` start with, and the words after it, or
 * undefined. A runner word may be a path (`/usr/local/bin/npx`).
 */
function runnerOf(words: string[]): { kind: DepKind; runner: string; rest: string[]; optionsAnywhere?: boolean } | undefined {
  const name = programName(words[0] ?? "");
  const [a, b] = [words[1], words[2]];
  switch (name) {
    case "npx":
    case "bunx":
      return { kind: "npm", runner: name, rest: words.slice(1) };
    case "npm":
      // npm exec reads options after the package too.
      return a === "exec" || a === "x" ? { kind: "npm", runner: `npm ${a}`, rest: words.slice(2), optionsAnywhere: true } : undefined;
    case "pnpm":
    case "yarn":
      return a === "dlx" ? { kind: "npm", runner: `${name} dlx`, rest: words.slice(2) } : undefined;
    case "bun":
      return a === "x" ? { kind: "npm", runner: "bun x", rest: words.slice(2) } : undefined;
    case "uvx":
      return { kind: "pypi", runner: "uvx", rest: words.slice(1) };
    case "uv":
      return a === "tool" && b === "run" ? { kind: "pypi", runner: "uv tool run", rest: words.slice(3) } : undefined;
    case "pipx":
      return a === "run" ? { kind: "pypi", runner: "pipx run", rest: words.slice(2) } : undefined;
    case "docker":
    case "podman":
      if (a === "run") return { kind: "oci", runner: `${name} run`, rest: words.slice(2) };
      if (a === "container" && b === "run") return { kind: "oci", runner: `${name} container run`, rest: words.slice(3) };
      return undefined;
  }
  return undefined;
}

/**
 * Dependency records for one consumer launched as `command args…` (MCP stdio
 * servers pass no shell). `cwd` resolves a relative program path; without an
 * absolute (or `~/`) `cwd` a relative program path is `unknown-form`.
 */
export function detectDeps(owner: string, command: string, args: string[], cwd?: string): DepRecord[] {
  return dedupe(detectRaw(owner, command, args, cwd));
}

function detectRaw(owner: string, command: string, args: string[], cwd: string | undefined): DepRecord[] {
  if (command.trim() === "") return [record(owner, "host", command, "unknown-form", { reason: "empty command" })];
  const run = runnerOf([command, ...args]);
  if (run !== undefined) {
    if (run.kind === "npm") return npmRunner(owner, run.runner, run.rest, run.optionsAnywhere === true);
    if (run.kind === "pypi") return pypiRunner(owner, run.runner, run.rest);
    return containerRun(owner, run.runner, run.rest);
  }
  // A program path: absolute or `~/`, or relative to an absolute cwd.
  let program: string | undefined;
  if (isPathValue(command)) program = command;
  else if (/[\\/]/.test(command)) {
    if (cwd === undefined || !isPathValue(cwd)) return [record(owner, "host", command, "unknown-form", { reason: RELATIVE_COMMAND })];
    program = `${cwd.replace(/[\\/]+$/, "")}/${command}`;
  }
  if (program === undefined) return [record(owner, "host", command, "pinned")];
  try {
    // Inside a suit tree, the tree hash approves it: build takes it from the artifact.
    if ("tree" in placeValue("command", program)) return [];
  } catch (err) {
    return [record(owner, "host", command, "unknown-form", { reason: (err as Error).message })];
  }
  // A relative program is approved where it really is (`cwd` joined, `./` resolved).
  return [record(owner, "host", program === command ? command : path.resolve(expandHome(program)!), "pinned")];
}

/** Shell keywords and builtins: a hook line starting with one is run by `sh` as text. */
const SHELL_WORDS: ReadonlySet<string> = new Set([
  "!", "{", "}", "[", "[[", "]]", ".", ":", "alias", "bg", "break", "builtin", "case", "cd", "command", "continue",
  "coproc", "declare", "do", "done", "echo", "elif", "else", "esac", "eval", "exec", "exit", "export", "false", "fc",
  "fg", "fi", "for", "function", "getopts", "hash", "if", "in", "jobs", "kill", "let", "local", "printf", "pwd", "read",
  "readonly", "return", "select", "set", "shift", "source", "test", "then", "time", "times", "trap", "true", "type",
  "typeset", "ulimit", "umask", "unalias", "unset", "until", "wait", "while",
]);

/**
 * True when `text` (shell source) uses syntax beyond plain words outside
 * single quotes: an operator, a redirection, a group, a substitution, an
 * expansion, a glob or a comment.
 */
function hasShellSyntax(text: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = undefined;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "$" || c === "`") return true;
    if (quote === '"') {
      if (c === '"') quote = undefined;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if ("|&;<>(){}#*?[]!\n\r".includes(c)) return true;
  }
  return false;
}

/** True when some word of `line` (split at spaces and shell operators) starts a package runner. */
function namesRunner(line: string): boolean {
  const words = line.split(/[\s|&;()<>`'"{}]+/).filter((w) => w !== "");
  return words.some((_w, i) => runnerOf(words.slice(i)) !== undefined);
}

/**
 * Dependency records for a hook's shell command line. Only the first word is
 * classified (ruling R20), by the same rule as an MCP command (`detectDeps`,
 * the rest of the line as its arguments); the full line is the approved text
 * (D5), so a later program (`jq . | npx x`) is part of that text.
 * - A first word that is a shell keyword or builtin, an assignment, or holds
 *   shell syntax runs the line under `sh`: one host `sh` record.
 * - A first-word package runner is `unknown-form` (PACKAGE_IN_LINE) when
 *   shell syntax appears in its words up to and including the package: it
 *   could change what is fetched. What follows the package belongs to the
 *   program, as the runner parsers already treat it.
 * - A line that can't be split is host `sh`, or `unknown-form` when it holds
 *   a package runner: which words name the package can't be told.
 */
export function detectHookDeps(owner: string, shellCommand: string): DepRecord[] {
  if (shellCommand.trim() === "") return [record(owner, "host", shellCommand, "unknown-form", { reason: "empty command" })];
  let words: Span[];
  try {
    words = shellSpans(shellCommand);
  } catch {
    if (namesRunner(shellCommand)) return [record(owner, "host", "sh", "unknown-form", { reason: PACKAGE_IN_LINE })];
    return [record(owner, "host", "sh", "pinned")];
  }
  const head = words[0];
  const plain =
    head !== undefined &&
    !SHELL_WORDS.has(head.text) &&
    !/^[A-Za-z_][A-Za-z0-9_]*=/.test(head.text) &&
    !hasShellSyntax(shellCommand.slice(head.start, head.end));
  if (!plain) return [record(owner, "host", "sh", "pinned")];
  const texts = words.map((w) => w.text);
  const records = detectDeps(owner, texts[0], texts.slice(1));
  const run = runnerOf(texts);
  if (run === undefined) return records;
  // The runner's words up to its last package token (the bin, the package or the image); all of them when none is found.
  let last = words.length - 1;
  const found = records.map((r) => texts.indexOf(r.bin ?? r.spec, 1)).filter((i) => i > 0);
  if (found.length > 0) last = Math.max(...found);
  if (hasShellSyntax(shellCommand.slice(head.start, words[last].end))) {
    return [record(owner, run.kind, run.runner, "unknown-form", { reason: PACKAGE_IN_LINE })];
  }
  return records;
}
