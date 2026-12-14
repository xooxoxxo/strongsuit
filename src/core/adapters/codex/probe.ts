/**
 * Probes the installed Codex CLI: its binary and version, and from the
 * version the capability table of each entry point (design §3.3, research
 * 2026-12-03, verified on `codex-cli 0.173.0`).
 *
 * Runs only `codex --version`: never a model call. Codex's own validator is
 * `--strict-config` on a launch, which compile's `validate` (C5) runs.
 */

import type { CapabilityTable, EntryPoint, ProbeResult } from "../../adapter.js";
import { HarnessUnavailableError } from "../errors.js";
import { resolveBinary, runTool } from "../run-tool.js";
import { testedNote } from "../versions.js";

const ENTRY_POINTS: readonly EntryPoint[] = ["interactive", "resume", "headless"];

/** Hook events the Codex docs list. From the docs only: no hook was run on 0.173.0 (research §1). */
const CODEX_HOOK_EVENTS: CapabilityTable["hookEvents"] = ["session_start", "prompt_submit", "pre_tool_use", "post_tool_use", "stop"];

function firstLine(s: string): string {
  return s.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
}

/**
 * The table of one entry point. Skills and MCP are exclusive (hidden per
 * item through `skills.config` and `mcp_servers.<n>.enabled`); rules append
 * (`developer_instructions` plus a generated `AGENTS.md`); hooks are the
 * owner's own config, which no suit can hide; Codex has no suit-owned
 * commands or agents. A thread swaps by resume, and headless has no thread
 * to swap, so it restarts. Headless records `approval_policy = never`
 * whatever was asked (design §13), so `shell: prompt` isn't enforceable
 * there.
 */
export function codexCaps(entryPoint: EntryPoint): CapabilityTable {
  const headless = entryPoint === "headless";
  const swap = headless ? ("restart" as const) : ("resume" as const);
  const exclusive = { supported: true, visibility: "exclusive" as const, swap };
  const unsupported = { supported: false, visibility: "additive" as const, swap };
  return {
    entryPoint,
    surfaces: {
      skills: exclusive,
      mcp: exclusive,
      hooks: { supported: true, visibility: "cannot-hide", swap },
      commands: unsupported,
      agents: unsupported,
      rules: { supported: true, visibility: "additive", swap },
    },
    rulesMode: "append",
    permissions: {
      filesystem: ["read-only", "workspace-write", "full"],
      network: ["deny", "allow"],
      shell: headless ? ["deny", "allow"] : ["deny", "prompt", "allow"],
      // Codex has no suit-wide tool deny (only `disabled_tools` on an MCP server): assessment decides per entry.
      tool_deny: [],
    },
    hookEvents: [...CODEX_HOOK_EVENTS],
    hide: {
      skillOverrides: false,
      enabledPlugins: false,
      strictMcp: false,
      skillsConfig: true,
      mcpEnabled: true,
      pluginEnabled: true,
      bundledSkills: true,
    },
    nativeHooks: false,
    flags: [],
  };
}

let platformOverride: NodeJS.Platform | null = null;

/** Test seam: the platform `probeCodex` sees (`null` restores the real one). */
export function setCodexPlatform(p: NodeJS.Platform | null): void {
  platformOverride = p;
}

/** Finds `codex` on `PATH` and probes it. Throws `HarnessUnavailableError` when it isn't there or doesn't run. */
export async function probeCodex(): Promise<ProbeResult> {
  // npm installs `codex.cmd`, which Node can't spawn without a shell, and a generated home links `auth.json`, which needs Developer Mode (L4).
  if ((platformOverride ?? process.platform) === "win32") {
    throw new HarnessUnavailableError("codex isn't supported on Windows yet: run it on macOS, Linux or WSL, or use the claude harness");
  }
  const binary = resolveBinary("codex");
  if (binary === undefined) throw new HarnessUnavailableError("codex isn't runnable: no codex on PATH");

  const v = runTool(binary, ["--version"]);
  if (v.status !== 0) {
    const line = firstLine(v.stderr);
    const why = v.status === null ? `\`codex --version\` didn't finish${line === "" ? "" : ` (${line})`}` : line || `\`codex --version\` exited ${v.status}`;
    throw new HarnessUnavailableError(`codex isn't runnable: ${why}`);
  }
  const version = /\d+\.\d+\.\d+/.exec(v.stdout)?.[0];
  if (version === undefined) throw new HarnessUnavailableError("codex isn't runnable: no version in `codex --version`");

  const capabilities = {} as Record<EntryPoint, CapabilityTable>;
  for (const e of ENTRY_POINTS) capabilities[e] = codexCaps(e);
  return { binary, version, tested: testedNote("codex", version) === undefined, validator: "native", capabilities };
}
