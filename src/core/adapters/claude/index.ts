/**
 * The Claude Code adapter. Probe, inventory and assessment are in place;
 * compile, validate and the launch contract come in Tasks 11 and 12.
 */

import { assessFromCaps, type Adapter } from "../../adapter.js";
import { claudeInventory } from "./inventory.js";
import { probeClaude } from "./probe.js";

function notYet(): never {
  throw new Error("not yet implemented");
}

export function claudeAdapter(): Adapter {
  return {
    harness: "claude",
    adapterVersion: "0.1.0",
    tiers: {},
    ownsModel: () => false,
    probe: probeClaude,
    inventory: claudeInventory,
    assess: (input) => assessFromCaps(input.suit, input.caps, input.ambient, "claude"),
    compile: notYet,
    validate: notYet,
    loadProfile: notYet,
    parseArgs: notYet,
    invocation: notYet,
  };
}
