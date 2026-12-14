/**
 * The Codex adapter: probe, capability tables, inventory, assessment, compile,
 * validate (`compile.ts`), arguments (`args.ts`) and the launch contract
 * (`session.ts`).
 */

import { assessFromCaps, hideableNow, type Adapter, type Assessment } from "../../adapter.js";
import { parseCodexArgs, wideningArgs } from "./args.js";
import { codexServerSkip, compileCodex, mcpToolName, validateCodex } from "./compile.js";
import { codexInventory } from "./inventory.js";
import { probeCodex } from "./probe.js";
import { codexAfterExit, codexChangedSuitNote, codexInvocation, codexThreadId } from "./session.js";

/**
 * The shared assessment, plus a loss that can't be waived per caller argument
 * that widens the suit's permissions, and each server Codex can't be given.
 * Compile writes no Codex hooks yet, so every suit hook is assessed as
 * unsupported (the table's `hooks` surface stays on for the owner's own).
 */
function assessCodex(input: Parameters<Adapter["assess"]>[0]): Assessment {
  const { surfaces } = input.caps;
  const caps = { ...input.caps, surfaces: { ...surfaces, hooks: { ...surfaces.hooks, supported: false } } };
  // `tool_deny` is judged per entry below: the shared check would call every entry enforced or none.
  const a = assessFromCaps(input.suit, { ...caps, permissions: { ...caps.permissions, tool_deny: ["*"] } }, input.ambient, "codex");
  const m = input.suit.resolved.manifest;
  const enforced = new Set<string>(Object.entries(m.mcp).flatMap(([name, s]) => (codexServerSkip(s) === undefined ? [name] : [])));
  for (const it of input.ambient.items) {
    // An owner server is denied in the profile under `inherit: ambient`, and absent when the suit hides it.
    if (it.surface === "mcp" && it.hideBy?.startsWith("mcpEnabled:") && (m.inherit === "ambient" || hideableNow(it, input.caps))) enforced.add(it.hideBy.slice("mcpEnabled:".length));
  }
  if (m.permissions.network === "deny" && m.permissions.filesystem === "full") {
    a.losses.push({ code: "permission-unenforced", message: "network=deny can't be enforced on codex with filesystem=full: Codex has no sandbox then, so the network stays open", waivable: true });
  }
  for (const name of m.permissions.tool_deny ?? []) {
    const t = mcpToolName(name);
    if (t !== undefined && enforced.has(t.server)) continue;
    a.losses.push({ code: "permission-unenforced", message: `tool_deny=${name} can't be enforced on codex: it can only deny a tool of an MCP server in the profile`, waivable: true });
  }
  for (const message of wideningArgs(input.suit.resolved.manifest.permissions, input.args)) {
    a.losses.push({ code: "permission-unenforced", message, waivable: false });
  }
  for (const [name, s] of Object.entries(input.suit.resolved.manifest.mcp)) {
    const key = `mcp:${name}`;
    const reason = codexServerSkip(s);
    if (reason !== undefined && !a.skipped.some((x) => x.key === key)) a.skipped.push({ key, reason });
  }
  return a;
}

export function codexAdapter(): Adapter {
  return {
    harness: "codex",
    adapterVersion: "0.1.0",
    // No tiers: with no per-harness model a tier maps to no model, so Codex uses its own default.
    tiers: {},
    ownsModel: (model) => /^(gpt-|codex-|o\d*(-|$))/.test(model),
    probe: probeCodex,
    inventory: codexInventory,
    assess: assessCodex,
    compile: compileCodex,
    validate: validateCodex,
    loadProfile: () => ({ skillDescCap: 1024, mcpSchemas: "upfront", eagerTools: [], rules: "full", agents: "none", commands: "none" }),
    parseArgs: parseCodexArgs,
    invocation: codexInvocation,
    nativeIdIn: codexThreadId,
    changedSuitNote: codexChangedSuitNote,
    afterExit: codexAfterExit,
  };
}
