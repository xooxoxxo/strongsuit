/**
 * Support classification (plan Task 21): turns an `Assessment` into what the
 * launch may do. Principle 7: restrictions fail closed, conveniences fail
 * open.
 *
 * - A loss (a restriction the harness can't honor) blocks. A waivable loss
 *   moves to `degraded` only when the owner's consent names the exact digest
 *   of the current waivable losses; a non-waivable loss always blocks.
 * - A convenience gap is a warning; `strict` makes it a block, and consent
 *   never covers that. A skipped entry is a convenience only when it names
 *   one: skipping a required hook or a restriction key (`permissions`,
 *   `settings`, `x:<harness>`, `xhook:…`) always blocks.
 * - The owner's own config that stays active (D8) is listed in `listed`, one
 *   finding per surface: never a warning, a block or a loss, even with
 *   `strict`, and its items get no `surface-additive` warning.
 * - Non-hideable built-in items are part of the harness (spec correction 14):
 *   listed in `builtins` for the banner, never a warning, block or loss. An
 *   entry in `builtin` that isn't `builtin && !hideable` blocks: milestone 2
 *   adapters return their own Assessment, and a wrong one must fail closed.
 *
 * Messages carry item names and reasons as raw text; escaping them for a
 * terminal is the renderer's job.
 */

import type { AmbientItem, Assessment, Loss, SurfaceKind } from "./adapter.js";
import type { BuiltSuit } from "./build.js";
import { digestOf } from "./hash.js";
import { HARNESSES, type Harness } from "./manifest/types.js";

export interface Finding {
  code: string;
  message: string;
}

export interface SupportReport {
  blocked: Finding[];
  degraded: Finding[];
  warnings: Finding[];
  builtins: Finding[];
  /** "also active from your <harness> config: <surface>: <names>"; never blocked, even with `strict` (D8). */
  listed: Finding[];
  /** The digest `--allow-degraded-security` must name: of the waivable losses, or null when there are none. */
  lossDigest: string | null;
}

const SURFACES: readonly SurfaceKind[] = ["skills", "commands", "agents", "rules", "mcp", "hooks"];
const LABEL: Record<SurfaceKind, string> = {
  skills: "skills",
  commands: "commands",
  agents: "agents",
  rules: "rules",
  mcp: "MCP servers",
  hooks: "hooks",
};

/**
 * The digest of a set of losses, or null when there are none. Each loss is
 * a fixed-shape record, so its text is only ever a JSON string value; the
 * records are sorted by their canonical form, so order doesn't matter but
 * every loss (duplicates included) does.
 */
export function lossDigest(losses: Loss[]): string | null {
  if (losses.length === 0) return null;
  const records = losses.map((l) => ({ code: l.code, message: l.message, waivable: l.waivable }));
  const sorted = records.map((r) => ({ key: digestOf(r), r })).sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return digestOf({ kind: "strongsuit-loss-digest", v: 1, losses: sorted.map((s) => s.r) });
}

/** Items grouped by surface, in the fixed surface order, each group in input order. */
function bySurface(items: AmbientItem[]): [SurfaceKind, AmbientItem[]][] {
  const out: [SurfaceKind, AmbientItem[]][] = [];
  for (const s of SURFACES) {
    const group = items.filter((i) => i.surface === s);
    if (group.length > 0) out.push([s, group]);
  }
  return out;
}

const names = (items: AmbientItem[]): string => items.map((i) => `'${i.name}'`).join(", ");

export function classifySupport(a: Assessment, suit: BuiltSuit, harness: Harness, flags: { strict?: boolean; degradedConsent?: string }): SupportReport {
  const blocked: Finding[] = [];
  const degraded: Finding[] = [];
  const warnings: Finding[] = [];
  const builtins: Finding[] = [];
  const listed: Finding[] = [];

  const waivable = a.losses.filter((l) => l.waivable);
  const digest = lossDigest(waivable);
  const consented = digest !== null && flags.degradedConsent === digest;
  for (const l of a.losses) {
    const f: Finding = { code: l.code, message: l.message };
    if (l.waivable && consented) degraded.push(f);
    else blocked.push(f);
  }

  // A skipped restriction is a loss of it, never a convenience (principle 7).
  const m = suit.resolved.manifest;
  const requiredHooks = new Set(suit.resolved.hookOrigins.filter((_h, i) => m.hooks[i]?.optional === false).map((h) => `hook:${h.id}`.toLowerCase()));
  const restriction = (key: string): boolean => {
    const k = key.toLowerCase();
    return requiredHooks.has(k) || k === "permissions" || k === "settings" || k.startsWith("x:") || k.startsWith("xhook:");
  };
  const conveniences: Finding[] = [];
  for (const s of a.skipped) {
    if (restriction(s.key)) blocked.push({ code: "skipped-restriction", message: `${s.key}: ${s.reason} (a restriction can't be skipped)` });
    else conveniences.push({ code: "skipped", message: `${s.key}: ${s.reason}` });
  }
  // Matched by content, not identity: an adapter's own Assessment may hold equal copies.
  const itemKey = (i: AmbientItem): string => `${i.surface}\0${i.name}\0${i.source}`;
  const own = new Set(a.ownConfig.map(itemKey));
  for (const [surface, items] of bySurface(a.additive.filter((i) => !own.has(itemKey(i))))) {
    conveniences.push({ code: "surface-additive", message: `ambient ${LABEL[surface]} stay visible on ${harness} (additive): ${names(items)}` });
  }
  const x = m.x;
  for (const other of HARNESSES) {
    if (other === harness) continue;
    const block = x[other];
    if (block !== undefined && Object.hasOwn(block, "hooks")) {
      conveniences.push({ code: "hook-other-harness", message: `x-${other} hooks won't run on ${harness}` });
    }
  }
  for (const c of suit.clashes) conveniences.push({ code: "layer-clash", message: c });
  (flags.strict === true ? blocked : warnings).push(...conveniences);

  const real = a.builtin.filter((i) => i.builtin && !i.hideable);
  for (const i of a.builtin) {
    if (real.includes(i)) continue;
    blocked.push({ code: "builtin-invalid", message: `${LABEL[i.surface]} '${i.name}' was listed as a non-hideable built-in item, but it isn't one` });
  }
  for (const [surface, items] of bySurface(real)) {
    builtins.push({ code: "builtin-items", message: `${harness} built-in ${LABEL[surface]} (part of the harness): ${names(items)}` });
  }

  for (const [surface, items] of bySurface(a.ownConfig)) {
    listed.push({ code: "own-config", message: `also active from your ${harness} config: ${LABEL[surface]}: ${names(items)}` });
  }

  return { blocked, degraded, warnings, builtins, listed, lossDigest: digest };
}
