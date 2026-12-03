/**
 * Dependency detection (spec gap 9, owner decisions Q1, Q2, Q4).
 *
 * Every consumer (an MCP server or a hook occurrence) gets its own records,
 * found by parsing its launch command. This is pure parsing: no file system,
 * no network, no process. Task 12 resolves, prefetches and hashes.
 *
 * Restrictions fail closed: a launch form the parser can't follow (an option
 * it doesn't know, a shell string, a wrapper like `env`) becomes an
 * `unknown-form` record with a reason, and the consumer stays inactive.
 * Option parsing always stops at the first positional: what follows belongs
 * to the program being run, not to the runner.
 */

import path from "node:path";

export type DepKind = "npm" | "pypi" | "oci" | "host" | "script";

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
  status: "pinned" | "unpinned" | "unknown-form";
  reason?: string;
  // Filled by Task 12:
  /** Prefetched copy at depsDir()/<id>; entry = executable path inside it. */
  artifact?: { id: string; treeHash: string; entry: string };
  /** The full dependency set, sorted by name. */
  closure?: { name: string; version: string; integrity: string; publishedAt: string }[];
  /** Reviewed with --allow-young-deps. */
  ageOverride?: boolean;
  /** host and script: realpath. */
  resolvedPath?: string;
  /** script outside the suit tree (Q2). */
  contentSha256?: string;
  /** script inside a suit component: `"<kind>:<name>/<path>"`. */
  inTree?: string;
}

export const INTERPRETERS: readonly string[] = Object.freeze([
  "node", "nodejs", "deno", "bun", "python", "python3", "ruby", "perl", "php", "bash", "zsh", "sh",
]);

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

/** Programs whose arguments name another program: the review can't see what they run. */
const WRAPPERS: ReadonlySet<string> = new Set(["env", "nohup", "exec"]);

const EXACT_SEMVER = /^\d+\.\d+\.\d+(-[\w.]+)?(\+[\w.]+)?$/;
const EXACT_PEP440 = /^\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?(\.dev\d+)?$/;
const NPM_SPEC = /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)(?:@(.*))?$/i;
const PYPI_SPEC = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(\[[A-Za-z0-9._,\s-]*\])?(.*)$/;
const OCI_DIGEST = /^sha256:[0-9a-f]{64}$/;
/** A URL or module specifier (`https:`, `jsr:`, `npm:`), not a Windows drive letter. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;

const RELATIVE_SCRIPT = "relative script path; set cwd or use an absolute path";
const CANT_SEE = "can't see what this runs";

type Extra = Partial<Pick<DepRecord, "name" | "version" | "digest" | "bin" | "reason">>;

function record(owner: string, kind: DepKind, spec: string, status: DepRecord["status"], extra: Extra = {}): DepRecord {
  const r: DepRecord = { key: `dep:${owner}:${kind}:${spec}`, owner, kind, spec, status };
  // C16: absent optionals are omitted, never set to undefined.
  if (extra.name !== undefined) r.name = extra.name;
  if (extra.version !== undefined) r.version = extra.version;
  if (extra.digest !== undefined) r.digest = extra.digest;
  if (extra.bin !== undefined) r.bin = extra.bin;
  if (extra.reason !== undefined) r.reason = extra.reason;
  return r;
}

/** The program name: basename without a Windows suffix; `python3.12` counts as `python3`. */
function programName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? command;
  const name = base.replace(/\.(exe|cmd|bat)$/i, "");
  return /^python3\.\d+$/.test(name) ? "python3" : name;
}

function isAbsolutePath(p: string): boolean {
  return path.posix.isAbsolute(p) || path.win32.isAbsolute(p);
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
  return record(owner, "npm", spec, "unpinned", { name, bin, reason: `no exact version (got '${version ?? spec}')` });
}

function npmRunner(owner: string, runner: string, args: string[]): DepRecord[] {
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
  if (rest === "") return record(owner, "pypi", spec, "unpinned", { name, bin, reason: `no exact version (got '${spec}')` });
  if (rest.startsWith("==")) version = rest.slice(2);
  else if (rest.startsWith("@")) version = rest.slice(1);
  else if (/^[<>=!~]/.test(rest)) return record(owner, "pypi", spec, "unpinned", { name, bin, reason: `no exact version (got '${rest}')` });
  else return notRegistry();
  version = version.trim();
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
  return record(owner, "oci", image, "unpinned", {
    name,
    version,
    reason: `no digest (got '${image}'); pin it as <image>@sha256:<digest>`,
  });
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

// ---------------------------------------------------------------- interpreters

interface InterpreterSyntax {
  /** Options whose value is skipped. */
  value: readonly string[];
  /** Options whose value is a script the interpreter loads. */
  script: readonly string[];
  /** Options whose value is inline code (shown in full by the review). */
  inline: readonly string[];
  /** Subcommands skipped before the script (`deno run`). */
  skip?: readonly string[];
  /** Subcommands that take inline code (`deno eval`). */
  inlineSub?: readonly string[];
  shell?: boolean;
  python?: boolean;
}

const NODE_LOADERS = ["-r", "--require", "--import", "--loader", "--experimental-loader"];

const SYNTAX: Record<string, InterpreterSyntax> = {
  node: {
    value: ["-C", "--conditions", "--input-type", "--title", "--inspect-port", "--env-file", "--watch-path",
      "--disable-warning", "--redirect-warnings", "--unhandled-rejections", "--dns-result-order",
      "--icu-data-dir", "--openssl-config", "--experimental-default-type"],
    script: NODE_LOADERS,
    inline: ["-e", "--eval", "-p", "--print"],
  },
  // Deno's -r is --reload, not a loader.
  deno: {
    value: ["-c", "--config", "--import-map", "--lock", "--cert", "--location", "--seed", "-L", "--log-level",
      "--env-file", "--ext"],
    script: ["--require", "--import", "--loader", "--preload"],
    inline: [],
    skip: ["run", "serve"],
    inlineSub: ["eval"],
  },
  bun: {
    value: ["--cwd", "--env-file", "--config", "-c", "--tsconfig-override"],
    script: [...NODE_LOADERS, "--preload"],
    inline: ["-e", "--eval", "-p", "--print"],
    skip: ["run"],
  },
  python: { value: ["-X", "-W", "-Q"], script: [], inline: ["-c"], python: true },
  ruby: { value: ["-I", "-r", "-C", "-E"], script: [], inline: ["-e"] },
  perl: { value: ["-I", "-M", "-m"], script: [], inline: ["-e", "-E"] },
  php: { value: ["-d", "-c", "-z"], script: ["-f", "-F"], inline: ["-r", "-B", "-R", "-E"] },
  sh: { value: ["-o", "-O", "+o", "+O"], script: [], inline: [], shell: true },
};
SYNTAX.nodejs = SYNTAX.node;
SYNTAX.python3 = SYNTAX.python;
SYNTAX.bash = SYNTAX.sh;
SYNTAX.zsh = SYNTAX.sh;

function scriptRecord(owner: string, file: string, cwd: string | undefined, viaOption: boolean): DepRecord {
  if (file === "-") return record(owner, "script", file, "unknown-form", { reason: `reads the program from stdin; ${CANT_SEE}` });
  if (!isAbsolutePath(file) && SCHEME.test(file)) {
    return record(owner, "script", file, "unknown-form", { reason: `'${file}' is a URL or module specifier, not a file; ${CANT_SEE}` });
  }
  if (isAbsolutePath(file)) return record(owner, "script", file, "pinned");
  // A loader option resolves a bare name as an installed module, not a file.
  if (viaOption && !/^\.\.?[\\/]/.test(file)) {
    return record(owner, "script", file, "unknown-form", { reason: `loads the installed module '${file}'; use an absolute path` });
  }
  if (cwd !== undefined && isAbsolutePath(cwd)) return record(owner, "script", path.resolve(cwd, file), "pinned");
  return record(owner, "script", file, "unknown-form", { reason: RELATIVE_SCRIPT });
}

function interpreter(owner: string, command: string, name: string, args: string[], cwd: string | undefined): DepRecord[] {
  const syntax = SYNTAX[name];
  const out: DepRecord[] = [record(owner, "host", command, "pinned")];
  const inList = (list: readonly string[], flag: string) => list.includes(flag);
  let i = 0;
  if (syntax.skip && args[0] !== undefined && syntax.skip.includes(args[0])) i = 1;
  else if (syntax.inlineSub && args[0] !== undefined && syntax.inlineSub.includes(args[0])) return out;
  for (; i < args.length; i++) {
    const t = args[i];
    if (t === "--") {
      const file = args[i + 1];
      if (file !== undefined) out.push(scriptRecord(owner, file, cwd, false));
      else if (syntax.shell) out.push(record(owner, "script", "-", "unknown-form", { reason: `a shell with no script reads commands from stdin; ${CANT_SEE}` }));
      return out;
    }
    if (t === "-" || !/^[-+]./.test(t)) {
      out.push(scriptRecord(owner, t, cwd, false));
      return out;
    }
    if (syntax.shell) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
        out.push(record(owner, "script", t, "unknown-form", { reason: `a shell ${t} string runs code the review can't see; put it in a script file` }));
        return out;
      }
      if (/^-[A-Za-z]*s[A-Za-z]*$/.test(t)) {
        out.push(record(owner, "script", "-", "unknown-form", { reason: `reads the program from stdin; ${CANT_SEE}` }));
        return out;
      }
    }
    // Split `--flag=value` and attached short values (`-cCODE`, `-mmod`).
    let flag = t;
    let attached: string | undefined;
    const eq = t.startsWith("--") ? t.indexOf("=") : -1;
    if (eq > 0) {
      flag = t.slice(0, eq);
      attached = t.slice(eq + 1);
    } else if (/^-[A-Za-z]/.test(t) && t.length > 2) {
      const short = t.slice(0, 2);
      if (inList(syntax.value, short) || inList(syntax.script, short) || inList(syntax.inline, short) || (syntax.python && short === "-m")) {
        flag = short;
        attached = t.slice(2);
      }
    }
    const takeValue = (): string | undefined => (attached !== undefined ? attached : args[++i]);
    if (syntax.python && flag === "-m") {
      const mod = takeValue();
      out.push(record(owner, "script", mod === undefined ? "-m" : `-m ${mod}`, "unknown-form", {
        reason: "python -m runs an installed module; use uvx <pkg>==<version>",
      }));
      return out;
    }
    if (inList(syntax.inline, flag)) return out;
    if (inList(syntax.script, flag)) {
      const file = takeValue();
      if (file === undefined) {
        out.push(record(owner, "script", flag, "unknown-form", { reason: `${flag} needs a value` }));
        return out;
      }
      out.push(scriptRecord(owner, file, cwd, true));
      continue;
    }
    if (inList(syntax.value, flag)) {
      if (takeValue() === undefined) return out;
      continue;
    }
    // Any other option is taken to be a switch with no separate value.
  }
  if (syntax.shell) out.push(record(owner, "script", "-", "unknown-form", { reason: `a shell with no script reads commands from stdin; ${CANT_SEE}` }));
  return out;
}

// ---------------------------------------------------------------- entry points

/**
 * Dependency records for one consumer launched as `command args…` (MCP stdio
 * servers pass no shell). `cwd` resolves a relative script path; without an
 * absolute `cwd` a relative path is `unknown-form`.
 */
export function detectDeps(owner: string, command: string, args: string[], cwd?: string): DepRecord[] {
  return dedupe(detectRaw(owner, command, args, cwd));
}

function detectRaw(owner: string, command: string, args: string[], cwd: string | undefined): DepRecord[] {
  if (command.trim() === "") return [record(owner, "host", command, "unknown-form", { reason: "empty command" })];
  const name = programName(command);
  const sub = (n: number) => args.slice(0, n).join(" ");
  const subUnknown = (kind: DepKind) => [
    record(owner, kind, args[0] === undefined ? command : `${command} ${args[0]}`, "unknown-form", {
      reason: `'${args[0] === undefined ? command : `${name} ${args[0]}`}' runs something the review can't see; use npx, uvx or docker run with a pinned version`,
    }),
  ];

  if (WRAPPERS.has(name)) {
    return [record(owner, "host", command, "unknown-form", { reason: `'${name}' starts another program; ${CANT_SEE}` })];
  }
  switch (name) {
    case "npx":
    case "bunx":
      return npmRunner(owner, name, args);
    case "npm":
      return args[0] === "exec" || args[0] === "x" ? npmRunner(owner, `npm ${args[0]}`, args.slice(1)) : subUnknown("npm");
    case "pnpm":
    case "yarn":
      return args[0] === "dlx" ? npmRunner(owner, `${name} dlx`, args.slice(1)) : subUnknown("npm");
    case "uvx":
      return pypiRunner(owner, "uvx", args);
    case "uv":
      return sub(2) === "tool run" ? pypiRunner(owner, "uv tool run", args.slice(2)) : subUnknown("pypi");
    case "pipx":
      return args[0] === "run" ? pypiRunner(owner, "pipx run", args.slice(1)) : subUnknown("pypi");
    case "docker":
    case "podman":
      if (args[0] === "run") return containerRun(owner, `${name} run`, args.slice(1));
      if (sub(2) === "container run") return containerRun(owner, `${name} container run`, args.slice(2));
      return subUnknown("oci");
    case "bun":
      if (args[0] === "x") return npmRunner(owner, "bun x", args.slice(1));
      break;
  }

  let spec = command;
  if (!isAbsolutePath(command) && /[\\/]/.test(command)) {
    if (cwd === undefined || !isAbsolutePath(cwd)) {
      return [record(owner, "host", command, "unknown-form", { reason: "relative command path; set cwd or use an absolute path" })];
    }
    spec = path.resolve(cwd, command);
  }
  if (INTERPRETERS.includes(name)) return interpreter(owner, spec, name, args, cwd);
  return [record(owner, "host", spec, "pinned")];
}

interface ShellWord {
  text: string;
  /** Contains an unquoted or double-quoted `$`, a glob, or a leading `~`. */
  expands: boolean;
}

/** Splits a simple shell command into words, or names the syntax it can't follow. */
function shellWords(s: string): { words: ShellWord[] } | { problem: string } {
  const words: ShellWord[] = [];
  let text = "";
  let expands = false;
  let inWord = false;
  const end = () => {
    if (inWord) words.push({ text, expands });
    text = "";
    expands = false;
    inWord = false;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === " " || c === "\t") {
      end();
      continue;
    }
    if (c === "\n" || c === "\r") return { problem: "a newline" };
    if ("|&;<>()`".includes(c)) return { problem: `'${c}'` };
    if (c === "#" && !inWord) return { problem: "'#'" };
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      if (close < 0) return { problem: "an unterminated quote" };
      text += s.slice(i + 1, close);
      inWord = true;
      i = close;
      continue;
    }
    if (c === '"') {
      inWord = true;
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        const q = s[j];
        if (q === "`") return { problem: "'`'" };
        if (q === "$" && s[j + 1] === "(") return { problem: "'$('" };
        if (q === "$") expands = true;
        if (q === "\\" && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1])) {
          text += s[++j];
          continue;
        }
        text += q;
      }
      if (j >= s.length) return { problem: "an unterminated quote" };
      i = j;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= s.length) return { problem: "a trailing backslash" };
      text += s[++i];
      inWord = true;
      continue;
    }
    if (c === "$" && s[i + 1] === "(") return { problem: "'$('" };
    if (c === "$" || c === "*" || c === "?" || c === "[" || c === "{" || (c === "~" && !inWord)) expands = true;
    text += c;
    inWord = true;
  }
  end();
  return { words };
}

/**
 * Dependency records for a hook's shell command. Only a simple command is
 * followed: the first word is the program. A pipeline, `&&`, `;`, a
 * redirection, `$(…)` or backticks make the whole command `unknown-form`.
 */
export function detectHookDeps(owner: string, shellCommand: string): DepRecord[] {
  const firstWord = shellCommand.trim().split(/\s+/)[0] ?? "";
  const unknown = (reason: string) => [record(owner, "host", firstWord, "unknown-form", { reason })];
  const parsed = shellWords(shellCommand);
  if ("problem" in parsed) return unknown(`the shell command uses ${parsed.problem}; ${CANT_SEE}; put it in a script`);
  const [head, ...rest] = parsed.words;
  if (head === undefined) return unknown("empty command");
  if (head.expands) return unknown(`the command word '${head.text}' is expanded by the shell; ${CANT_SEE}`);
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head.text)) {
    return unknown(`an environment assignment before the command; ${CANT_SEE}`);
  }
  const expanded = rest.filter((w) => w.expands).map((w) => w.text);
  const tainted = (spec: string) => expanded.some((w) => w === spec || w.endsWith(`=${spec}`));
  const records = detectDeps(owner, head.text, rest.map((w) => w.text));
  return records.map((r) =>
    r.kind !== "host" && tainted(r.spec)
      ? record(owner, r.kind, r.spec, "unknown-form", { reason: `'${r.spec}' is expanded by the shell; ${CANT_SEE}` })
      : r,
  );
}
