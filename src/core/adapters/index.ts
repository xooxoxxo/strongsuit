/**
 * The adapter registry: which harnesses strongsuit can launch, and how to
 * get the adapter for one. Claude is complete; Codex has its probe and
 * capability tables (M3 chunk C3) and gains the rest in C4 to C6.
 */

import type { Adapter } from "../adapter.js";
import { HARNESSES, type Harness } from "../manifest/types.js";
import { claudeAdapter } from "./claude/index.js";
import { codexAdapter } from "./codex/index.js";

/** The harnesses that have an adapter, in the order the CLI names them. */
export const ADAPTED_HARNESSES: readonly Harness[] = ["claude", "codex"];

/** The harness `suit run` uses when none is named. */
export const DEFAULT_HARNESS: Harness = "claude";

export function hasAdapter(h: Harness): boolean {
  return ADAPTED_HARNESSES.includes(h);
}

/** The adapter for `harness`. Throws for one with no adapter: check `resolveHarness` first. */
export function adapterFor(harness: Harness): Adapter {
  switch (harness) {
    case "claude":
      return claudeAdapter();
    case "codex":
      return codexAdapter();
    default:
      throw new Error(`no adapter for harness '${harness}' (adapters: ${ADAPTED_HARNESSES.join(", ")})`);
  }
}

/**
 * Turns a harness name from the command line into a launchable `Harness`.
 * An unknown name, or a known one with no adapter, gives a message that names
 * the harnesses that work. No name gives the default.
 */
export function resolveHarness(name: string | undefined): { ok: true; harness: Harness } | { ok: false; message: string } {
  if (name === undefined) return { ok: true, harness: DEFAULT_HARNESS };
  const works = `harnesses that work: ${ADAPTED_HARNESSES.join(", ")}`;
  if (!(HARNESSES as readonly string[]).includes(name)) return { ok: false, message: `unknown harness '${name}' (${works})` };
  const harness = name as Harness;
  if (!hasAdapter(harness)) return { ok: false, message: `harness '${name}' can't be launched yet (${works})` };
  return { ok: true, harness };
}
