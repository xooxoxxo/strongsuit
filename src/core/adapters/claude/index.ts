/**
 * The Claude Code adapter. Probe, inventory, assessment, compile and
 * validate are in place; the launch contract comes in Task 12.
 */

import { assessFromCaps, type Adapter, type Assessment } from "../../adapter.js";
import { compileClaude, validateClaude } from "./compile.js";
import { claudeInventory } from "./inventory.js";
import { probeClaude } from "./probe.js";
import { xClaudePermissions } from "./settings.js";

function notYet(): never {
  throw new Error("not yet implemented");
}

/**
 * `assessFromCaps`, plus a loss that can't be waived per `x-claude.permissions`
 * key compile can't deliver (ruling R8), and each `ws` server skipped: Claude
 * has no ws transport.
 */
export function assessClaude(input: Parameters<Adapter["assess"]>[0]): Assessment {
  const a = assessFromCaps(input.suit, input.caps, input.ambient, "claude");
  const m = input.suit.resolved.manifest;
  for (const message of xClaudePermissions(m.x.claude).problems) a.losses.push({ code: "permission-unenforced", message, waivable: false });
  for (const name of Object.keys(m.mcp)) {
    const key = `mcp:${name}`;
    if (m.mcp[name].transport === "ws" && !a.skipped.some((s) => s.key === key)) a.skipped.push({ key, reason: "ws transport isn't supported on claude" });
  }
  return a;
}

export function claudeAdapter(): Adapter {
  return {
    harness: "claude",
    adapterVersion: "0.1.0",
    tiers: {},
    ownsModel: () => false,
    probe: probeClaude,
    inventory: claudeInventory,
    assess: assessClaude,
    compile: compileClaude,
    validate: validateClaude,
    loadProfile: notYet,
    parseArgs: notYet,
    invocation: notYet,
  };
}
