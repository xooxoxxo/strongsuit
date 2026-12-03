/**
 * Review state (plan Task 18): what is pending against the lock.
 *
 * `pendingFrom` is used by the review flow (Task 19); `reviewState`, the
 * drift report, joins it here in Task 18.
 */

import type { SuitLock } from "../lock.js";
import type { Pending } from "./decide.js";
import type { ItemType, ReviewItemV2, RiskClass } from "./plan.js";

const FILE_KINDS = new Set(["skills", "commands", "agents", "rules"]);
const WHOLE_KEYS = new Set<ItemType>(["permissions", "settings", "manifest"]);
const RISK: Record<ItemType, RiskClass> = {
  file: "orange",
  mcp: "orange",
  manifest: "orange",
  hook: "red",
  xhook: "red",
  x: "red",
  permissions: "red",
  settings: "red",
};

/**
 * The item type a pinned key names, from its prefix. An unrecognised key is
 * treated as red (`x`), so its removal is never shown as harmless.
 */
function typeOfKey(key: string): ItemType {
  if (WHOLE_KEYS.has(key as ItemType)) return key as ItemType;
  const prefix = key.slice(0, key.indexOf(":"));
  if (FILE_KINDS.has(prefix)) return "file";
  if (prefix === "mcp" || prefix === "hook" || prefix === "xhook" || prefix === "x") return prefix;
  return "x";
}

/**
 * The items to decide: `new` (not pinned), `changed` (pinned with another
 * hash; carries the approved detail), then `removed` (pinned keys the plan no
 * longer has, in lock order). A removed item keeps the pinned detail, hash and
 * `restriction`, which is all `decide` looks at for it (C25).
 *
 * `held` names the owners the stage holds inactive: they are still listed,
 * so a pin for one is not `removed` (its pin is carried forward).
 */
export function pendingFrom(items: ReviewItemV2[], lock: SuitLock | undefined, held: Iterable<string> = []): Pending[] {
  const pinned = lock?.items ?? {};
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(pinned, k);
  const out: Pending[] = [];
  for (const item of items) {
    if (!has(item.key)) out.push({ item, state: "new" });
    else if (pinned[item.key].hash !== item.hash) out.push({ item, state: "changed", previousDetail: pinned[item.key].detail });
  }
  const live = new Set([...items.map((i) => i.key), ...held]);
  for (const key of Object.keys(pinned)) {
    if (live.has(key)) continue;
    const p = pinned[key];
    const type = typeOfKey(key);
    out.push({
      item: { key, type, risk: RISK[type], reason: "removed", detail: p.detail, hash: p.hash, restriction: p.restriction },
      state: "removed",
    });
  }
  return out;
}
