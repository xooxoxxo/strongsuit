/**
 * The Claude Code adapter: probe, inventory, assessment, compile, validate,
 * and the launch contract (arguments and invocation, `args.ts`).
 */

import { assessFromCaps, type Adapter, type Assessment, type LoadProfile } from "../../adapter.js";
import { claudeInvocation, parseClaudeArgs } from "./args.js";
import { compileClaude, validateClaude } from "./compile.js";
import { claudeInventory } from "./inventory.js";
import { probeClaude } from "./probe.js";
import { xClaudePermissions } from "./settings.js";

const LOAD_PROFILE: LoadProfile = { skillDescCap: 1024, mcpSchemas: "upfront", eagerTools: [], rules: "full", agents: "description", commands: "description" };

/**
 * `assessFromCaps`, plus a loss that can't be waived per `x-claude.permissions`
 * key compile can't deliver, a waivable loss for `filesystem: read-only`
 * while shell isn't `deny` (the shell can still write; ruling R8), and each
 * `ws` server skipped: Claude has no ws transport.
 */
export function assessClaude(input: Parameters<Adapter["assess"]>[0]): Assessment {
  const a = assessFromCaps(input.suit, input.caps, input.ambient, "claude");
  const m = input.suit.resolved.manifest;
  for (const message of xClaudePermissions(m.x.claude).problems) a.losses.push({ code: "permission-unenforced", message, waivable: false });
  const p = m.permissions;
  if (p.filesystem === "read-only" && p.shell !== "deny") {
    a.losses.push({ code: "permission-unenforced", message: `filesystem=read-only can't be enforced on claude while shell is ${p.shell ?? "unset"}`, waivable: true });
  }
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
    tiers: { fast: "haiku", balanced: "sonnet", reasoning: "opus" },
    ownsModel: (model) => /^(claude-|haiku$|sonnet$|opus$)/.test(model),
    probe: probeClaude,
    inventory: claudeInventory,
    assess: assessClaude,
    compile: compileClaude,
    validate: validateClaude,
    loadProfile: () => ({ ...LOAD_PROFILE, eagerTools: [] }),
    parseArgs: parseClaudeArgs,
    invocation: claudeInvocation,
  };
}
