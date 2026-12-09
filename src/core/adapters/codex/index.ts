/**
 * The Codex adapter: probe, capability tables, inventory, assessment, compile,
 * validate (`compile.ts`), arguments (`args.ts`) and the launch contract
 * (`session.ts`).
 */

import { assessFromCaps, type Adapter, type Assessment } from "../../adapter.js";
import { parseCodexArgs, wideningArgs } from "./args.js";
import { codexServerSkip, compileCodex, validateCodex } from "./compile.js";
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
  const a = assessFromCaps(input.suit, caps, input.ambient, "codex");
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
