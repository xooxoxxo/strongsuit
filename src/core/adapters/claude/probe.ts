/**
 * Probes the installed Claude Code: its binary, version, the flags its
 * `--help` lists, and whether it has a native plugin validator. The
 * capability table follows from the flags it found.
 *
 * Runs only `claude --version`, `claude --help` and
 * `claude plugin validate --help`: never a model call.
 */

import type { CapabilityTable, EntryPoint, ProbeResult } from "../../adapter.js";
import { PORTABLE_HOOK_EVENTS } from "../../manifest/hooks.js";
import { HarnessUnavailableError } from "../errors.js";
import { resolveBinary, runTool } from "../run-tool.js";
import { testedNote } from "../versions.js";

/** Without one of these, strongsuit can't launch a suit on Claude. */
export const CLAUDE_REQUIRED_FLAGS: readonly string[] = ["--settings", "--mcp-config", "--agents", "--session-id", "--resume"];
/** Each lowers a capability when missing (see `claudeCaps`). */
export const CLAUDE_OPTIONAL_FLAGS: readonly string[] = ["--plugin-dir", "--strict-mcp-config", "--append-system-prompt-file"];

const ENTRY_POINTS: readonly EntryPoint[] = ["interactive", "resume", "headless"];

// Moved to `../errors.ts`; re-exported so existing imports keep working.
export { HarnessUnavailableError };

const FLAG = /(?<![\w-])(--[a-z0-9][a-z0-9-]*)(?:\[(-[a-z0-9-]+)\])?/gi;
const BRACKETED = /(?<![\w-])(--[a-z0-9][a-z0-9-]*)\[(-[a-z0-9-]+)\]/gi;
/** An option line: at most 4 spaces of indentation, then `-`; its spec runs to the first gap of 2+ spaces. */
const OPTION_LINE = /^ {0,4}(-.*?)(?: {2,}|$)/;

/**
 * The long flags `--help` lists, sorted and unique. A flag counts when it is
 * in the option spec that starts an option line (`-r, --resume [value]`,
 * `--allowedTools, --allowed-tools <tools...>`), not when description prose
 * mentions it, even at the start of a wrapped line (those are indented
 * deeper). A bracketed form names both flags (`--system-prompt[-file]` gives
 * `--system-prompt` and `--system-prompt-file`) and counts anywhere, prose
 * included: Claude 2.1.336 lists `--append-system-prompt-file` only as
 * `--append-system-prompt[-file]` in the `--bare` description, and no option
 * line names it, so requiring an option line would mark every Claude
 * `rulesMode: "unsupported"`.
 */
export function helpFlags(text: string): string[] {
  const flags = new Set<string>();
  const add = (m: RegExpMatchArray) => {
    flags.add(m[1]);
    if (m[2] !== undefined) flags.add(m[1] + m[2]);
  };
  for (const line of text.split("\n")) {
    const spec = OPTION_LINE.exec(line)?.[1];
    if (spec !== undefined) for (const m of spec.matchAll(FLAG)) add(m);
  }
  for (const m of text.matchAll(BRACKETED)) add(m);
  return [...flags].sort();
}

function firstLine(s: string): string {
  return s.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
}

/** Why `claude <args>` failed: its first stderr line, or that it didn't finish (with the runner's reason). */
function failure(args: string, r: { status: number | null; stderr: string }): string {
  const line = firstLine(r.stderr);
  if (r.status === null) return `\`claude ${args}\` didn't finish${line === "" ? "" : ` (${line})`}`;
  return line || `\`claude ${args}\` exited ${r.status}`;
}

/**
 * The same table on every entry point. Skills, MCP and hooks are exclusive
 * (hidden by `skillOverrides`/`enabledPlugins`, `--strict-mcp-config`, and
 * the suit's settings); commands, agents and rules add to the owner's own.
 * `workspace-write` and `network: deny` stay losses until the sandbox
 * research (M5).
 */
function claudeCaps(entryPoint: EntryPoint, flags: string[]): CapabilityTable {
  const has = (f: string) => flags.includes(f);
  const pluginDir = has("--plugin-dir");
  const exclusive = (supported: boolean) => ({ supported, visibility: "exclusive" as const, swap: "resume" as const });
  const additive = (supported: boolean) => ({ supported, visibility: "additive" as const, swap: "resume" as const });
  return {
    entryPoint,
    surfaces: {
      skills: exclusive(pluginDir),
      mcp: exclusive(true),
      hooks: exclusive(true),
      commands: additive(pluginDir),
      agents: additive(true),
      rules: additive(true),
    },
    rulesMode: has("--append-system-prompt-file") ? "append" : "unsupported",
    permissions: {
      filesystem: ["read-only", "full"],
      network: ["allow"],
      shell: ["deny", "prompt", "allow"],
      tool_deny: ["*"],
    },
    hookEvents: [...PORTABLE_HOOK_EVENTS],
    hide: {
      skillOverrides: true,
      enabledPlugins: true,
      strictMcp: has("--strict-mcp-config"),
      skillsConfig: false,
      mcpEnabled: false,
      pluginEnabled: false,
      bundledSkills: false,
    },
    nativeHooks: true,
    flags: [...flags],
  };
}

/**
 * Finds `claude` on `PATH` and probes it. Throws `HarnessUnavailableError`
 * when it isn't there, doesn't run, or lacks a required flag.
 */
export async function probeClaude(): Promise<ProbeResult> {
  const binary = resolveBinary("claude");
  if (binary === undefined) throw new HarnessUnavailableError("claude isn't runnable: no claude on PATH");

  const v = runTool(binary, ["--version"]);
  const version = v.status === 0 ? /\d+\.\d+\.\d+/.exec(v.stdout)?.[0] : undefined;
  if (version === undefined) {
    const why = v.status === 0 ? firstLine(v.stderr) || "no version in `claude --version`" : failure("--version", v);
    throw new HarnessUnavailableError(`claude isn't runnable: ${why}`);
  }

  const help = runTool(binary, ["--help"]);
  if (help.status !== 0) {
    throw new HarnessUnavailableError(`claude isn't runnable: ${failure("--help", help)}`);
  }
  const flags = helpFlags(help.stdout);
  for (const f of CLAUDE_REQUIRED_FLAGS) {
    if (!flags.includes(f)) throw new HarnessUnavailableError(`claude ${version} lacks ${f}, which strongsuit needs`);
  }

  const validate = runTool(binary, ["plugin", "validate", "--help"]);
  const capabilities = {} as Record<EntryPoint, CapabilityTable>;
  for (const e of ENTRY_POINTS) capabilities[e] = claudeCaps(e, flags);
  return {
    binary,
    version,
    tested: testedNote("claude", version) === undefined,
    validator: validate.status === 0 ? "native" : "schema-probe",
    capabilities,
  };
}
