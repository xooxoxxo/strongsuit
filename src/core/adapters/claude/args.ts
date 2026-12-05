/**
 * The Claude launch contract (plan Task 12): which caller arguments would
 * undo the suit, and the process a launch spawns.
 *
 * A refused argument is reported by its flag only, never its value: a
 * value such as inline `--settings` JSON may hold a secret.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Invocation, ParsedArgs, SessionContext } from "../../adapter.js";
import type { CompileInput } from "../../build.js";
import type { CompileResult } from "../../compile.js";

const SERVERS = "is set by the suit; add the server to the suit's mcp instead";
const SETTINGS = "is set by the suit; use the suit's permissions or x-claude instead";
const PLUGINS = "is set by the suit; add the skill or command to the suit instead";
const PROMPTS = "is set by the suit; add it to the suit's agents or rules instead";
const BARE = "skips what the suit loads; it can't be combined with a suit";
const PERMISSIONS = "skips the suit's permissions; change the suit's permissions instead";
const SESSION = "would lose the suit binding; use 'suit resume' instead";

const BYPASS = "--permission-mode bypassPermissions";

/** Flag (or `--permission-mode bypassPermissions`) → why it is refused and what to change. */
export const CLAUDE_REFUSED_ARGS: Record<string, string> = Object.fromEntries(
  (
    [
      [["--mcp-config", "--strict-mcp-config"], SERVERS],
      [["--settings", "--setting-sources"], SETTINGS],
      [["--plugin-dir", "--plugin-url"], PLUGINS],
      [["--agents", "--append-system-prompt-file", "--append-system-prompt", "--system-prompt", "--system-prompt-file"], PROMPTS],
      [["--bare"], BARE],
      [["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", BYPASS], PERMISSIONS],
      [["--resume", "-r", "--continue", "-c", "--session-id", "--fork-session", "--no-session-persistence"], SESSION],
    ] as const
  ).flatMap(([flags, why]) => flags.map((f) => [f, `${f} ${why}`])),
);

/** Refused flags that take a value, so the value isn't read as a kept argument. */
const TAKES_VALUE = new Set([
  "--mcp-config",
  "--settings",
  "--setting-sources",
  "--plugin-dir",
  "--plugin-url",
  "--agents",
  "--append-system-prompt-file",
  "--append-system-prompt",
  "--system-prompt",
  "--system-prompt-file",
  "--resume",
  "-r",
  "--session-id",
]);

/** Refused flags that take any number of values (commander `<values...>`): only `--mcp-config <configs...>`. */
const VARIADIC = new Set(["--mcp-config"]);
/**
 * Short aliases that take a value, required or optional: in a `-X…` token
 * the rest of it is that value (commander). From 2.1.337 `--help`:
 * `-d, --debug [filter]`, `-n, --name <name>`, `-r, --resume [value]`,
 * `-w, --worktree [name]`.
 */
export const CLAUDE_SHORT_VALUE_ALIASES: ReadonlySet<string> = new Set(["-d", "-n", "-r", "-w"]);

/**
 * A single-dash token (`-p`, `-pc`, `-r<id>`, `-pr<id>`, `-r=<id>`), read the
 * way commander reads it: letter by letter, until an alias that takes a
 * value, whose value is the rest of the token. Returns the refused aliases
 * it holds, whether it holds `-p`, and whether its last alias takes a value
 * that wasn't attached (so the next argument is that value).
 */
function readShort(token: string): { refused: string[]; headless: boolean; wantsValue: boolean } {
  const refused: string[] = [];
  let headless = false;
  for (let k = 1; k < token.length; k++) {
    const alias = `-${token[k]}`;
    if (Object.hasOwn(CLAUDE_REFUSED_ARGS, alias)) refused.push(alias);
    if (alias === "-p") headless = true;
    if (CLAUDE_SHORT_VALUE_ALIASES.has(alias)) return { refused, headless, wantsValue: k === token.length - 1 };
  }
  return { refused, headless, wantsValue: false };
}

/** Whether `a` is a value rather than an option. */
const isValue = (a: string | undefined): a is string => a !== undefined && !a.startsWith("-");

/**
 * Parses the caller's arguments. Each refused flag (`--flag value`,
 * `--flag=value`, a short alias, alone, in a cluster such as `-pc`, or with
 * an attached value such as `-r<id>`) is reported with its message; its
 * value is dropped. Arguments after `--` are checked too (fail closed).
 * `-p`/`--print` is kept and makes the run headless. Everything else is
 * kept, in order.
 */
export function parseClaudeArgs(args: string[]): ParsedArgs {
  const refused: ParsedArgs["refused"] = [];
  const kept: string[] = [];
  let headless = false;
  const refuse = (flag: string): void => {
    refused.push({ arg: flag, message: CLAUDE_REFUSED_ARGS[flag] });
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const flag = eq > 0 ? a.slice(0, eq) : a;
      if (flag === "--permission-mode") {
        const value = eq > 0 ? a.slice(eq + 1) : args[i + 1];
        if (value === "bypassPermissions") {
          refuse(BYPASS);
          if (eq < 0) i++;
          continue;
        }
      } else if (Object.hasOwn(CLAUDE_REFUSED_ARGS, flag)) {
        refuse(flag);
        if (eq < 0 && TAKES_VALUE.has(flag) && isValue(args[i + 1])) {
          i++;
          if (VARIADIC.has(flag)) while (isValue(args[i + 1])) i++;
        }
        continue;
      }
      if (a === "--print") headless = true;
      kept.push(a);
      continue;
    }
    if (a.length > 1 && a.startsWith("-")) {
      const s = readShort(a);
      if (s.refused.length > 0) {
        for (const f of s.refused) refuse(f);
        // The value of a refused alias (`-r <id>`) goes with it.
        if (s.wantsValue && isValue(args[i + 1])) i++;
        continue;
      }
      if (s.headless) headless = true;
    }
    kept.push(a);
  }
  return { refused, kept, headless };
}

const SECRET_TEMPLATES = "secret-templates.json";

/** `${STRONGSUIT_SESSION_HOME}` and `${STRONGSUIT_SESSION_ID}` in `s`, bound to this session. */
function bindSession(s: string, ctx: SessionContext): string {
  return s.split("${STRONGSUIT_SESSION_HOME}").join(ctx.sessionHome).split("${STRONGSUIT_SESSION_ID}").join(ctx.sessionId);
}

/**
 * The secret servers compile noted (`secret-server`), as one MCP config for
 * this invocation: `{ mcpServers: { <name>: <template> } }`, the templates
 * read from the artifact's `secret-templates.json` (stdio entries there are
 * already bound to the artifact's `launch` data). Undefined when there are
 * none. Templates keep their `${…}` references; the launcher renders them.
 */
function secretServers(compiled: CompileResult): { mcpServers: Record<string, unknown> } | undefined {
  const names = compiled.notes.filter((n) => n.code === "secret-server").map((n) => n.message);
  if (names.length === 0) return undefined;
  const file = path.join(compiled.artifactDir, SECRET_TEMPLATES);
  let templates: Record<string, unknown>;
  try {
    templates = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch (cause) {
    throw new Error(`claude invocation: ${SECRET_TEMPLATES} is missing or unreadable in the artifact`, { cause });
  }
  const mcpServers: Record<string, unknown> = Object.create(null);
  for (const name of names) {
    if (templates === null || typeof templates !== "object" || !Object.hasOwn(templates, name)) {
      throw new Error(`claude invocation: no template for secret server ${JSON.stringify(name)}`);
    }
    mcpServers[name] = templates[name];
  }
  return { mcpServers };
}

/**
 * The process one launch spawns:
 * - `bin` is the binary the probe ran (`input.harnessBinary`);
 * - `args`: the compiled args, with a second `--mcp-config <secret file>`
 *   right after the artifact's when there are secret servers; then the
 *   caller's kept args; then `--session-id <nativeId>`, or
 *   `--resume <nativeId>` when resuming. The session flag comes last, so
 *   the variadic `--mcp-config` never swallows a positional prompt;
 * - `env`: the compiled literal env, `STRONGSUIT_SESSION_ID` and
 *   `STRONGSUIT_SUIT`;
 * - `secretFile`: `<sessionHome>/claude-mcp-secret.<8 hex>.json`, a fresh
 *   name per invocation, so two resumes of one id never share a file. The
 *   launcher renders and writes it (0600) before spawning (Task 13).
 */
export function claudeInvocation(compiled: CompileResult, input: CompileInput, ctx: SessionContext, parsed: ParsedArgs): Invocation {
  const args = compiled.args.map((a) => bindSession(a, ctx));
  const env: Record<string, string> = {};
  for (const [name, v] of Object.entries(compiled.env)) {
    // A template holds a secret reference: it never goes into the process env from here.
    if (!("literal" in v)) throw new Error(`claude invocation: env ${name} is a secret template; claude takes secrets only through the session MCP file`);
    env[name] = bindSession(v.literal, ctx);
  }
  env.STRONGSUIT_SESSION_ID = ctx.sessionId;
  env.STRONGSUIT_SUIT = input.suit.resolved.id;

  const json = secretServers(compiled);
  let secretFile: Invocation["secretFile"];
  if (json !== undefined) {
    secretFile = { path: path.join(ctx.sessionHome, `claude-mcp-secret.${randomBytes(4).toString("hex")}.json`), json };
    const at = args.indexOf("--mcp-config");
    if (at < 0 || at + 1 >= args.length) throw new Error("claude invocation: the compiled args have no --mcp-config to follow");
    args.splice(at + 2, 0, "--mcp-config", secretFile.path);
  }

  args.push(...parsed.kept, ctx.resume ? "--resume" : "--session-id", ctx.nativeId);
  const inv: Invocation = { bin: input.harnessBinary, args, env, cwd: ctx.cwd };
  if (secretFile !== undefined) inv.secretFile = secretFile;
  return inv;
}
