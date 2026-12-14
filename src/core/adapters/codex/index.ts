/**
 * The Codex adapter. M3 chunk C3 supplies the probe, capability tables and
 * model ownership; inventory, compile, validate and the launch contract
 * arrive in C4 to C6 and throw "not yet" until then.
 */

import { assessFromCaps, type Adapter } from "../../adapter.js";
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
    inventory: () => Promise.reject(notYet("inventory", "C4")),
    // The shared assessment; compile (C5) adds Codex's own losses.
    assess: ({ suit, caps, ambient }) => assessFromCaps(suit, caps, ambient, "codex"),
    compile: () => {
      throw notYet("compile", "C5");
    },
    validate: () => Promise.reject(notYet("validate", "C5")),
    loadProfile: () => ({ skillDescCap: 1024, mcpSchemas: "upfront", eagerTools: [], rules: "full", agents: "none", commands: "none" }),
    parseArgs: () => {
      throw notYet("argument parsing", "C6");
    },
    invocation: () => {
      throw notYet("invocation", "C6");
    },
  };
}
