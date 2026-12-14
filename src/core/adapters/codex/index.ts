/**
 * The Codex adapter: probe, capability tables, inventory, assessment, compile
 * and validate. The launch contract (argument parsing, invocation) arrives in
 * C6 and throws "not yet" until then.
 */

import { assessFromCaps, type Adapter } from "../../adapter.js";
import { compileCodex, validateCodex } from "./compile.js";
import { codexInventory } from "./inventory.js";
import { probeCodex } from "./probe.js";

function notYet(what: string, chunk: string): Error {
  return new Error(`codex ${what} is not yet implemented (M3 ${chunk})`);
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
    // The shared assessment.
    assess: ({ suit, caps, ambient }) => assessFromCaps(suit, caps, ambient, "codex"),
    compile: compileCodex,
    validate: validateCodex,
    loadProfile: () => ({ skillDescCap: 1024, mcpSchemas: "upfront", eagerTools: [], rules: "full", agents: "none", commands: "none" }),
    parseArgs: () => {
      throw notYet("argument parsing", "C6");
    },
    invocation: () => {
      throw notYet("invocation", "C6");
    },
  };
}
