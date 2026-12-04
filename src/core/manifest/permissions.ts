/**
 * Portable permissions of a v2 manifest. They apply to the agent and its
 * subagents (design §3.1, D4); each axis holds one value. Merging is per
 * axis, and a restriction is never widened silently (principle 7:
 * restrictions fail closed).
 */

import { ManifestError } from "./types.js";

export interface Permissions {
  filesystem?: "read-only" | "workspace-write" | "full";
  network?: "deny" | "allow";
  shell?: "deny" | "prompt" | "allow";
  /** Sorted and deduped. */
  tool_deny?: string[];
}
export type PermissionAxis = keyof Permissions;
type RankedAxis = Exclude<PermissionAxis, "tool_deny">;

/** Values of each ranked axis, narrowest first. */
const RANKS: Record<RankedAxis, readonly string[]> = {
  filesystem: ["read-only", "workspace-write", "full"],
  network: ["deny", "allow"],
  shell: ["deny", "prompt", "allow"],
};
const RANKED: readonly RankedAxis[] = ["filesystem", "network", "shell"];
const AXES: readonly PermissionAxis[] = ["filesystem", "network", "shell", "tool_deny"];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isAxis(key: string): key is PermissionAxis {
  return (AXES as readonly string[]).includes(key);
}

function rank(axis: RankedAxis, value: string): number {
  const i = RANKS[axis].indexOf(value);
  if (i < 0) throw new Error(`${axis}: unknown value '${value}' (known: ${RANKS[axis].join(", ")})`);
  return i;
}

/** True when `b` is wider (more permissive) than `a` on `axis`. */
export function isWider(axis: RankedAxis, a: string, b: string): boolean {
  return rank(axis, b) > rank(axis, a);
}

function sortedUnique(list: string[]): string[] {
  return [...new Set(list)].sort();
}

/**
 * Validates and normalizes the `permissions` mapping. A ranked axis takes one
 * of its values; `tool_deny` takes a list of tool names. The removed scoped
 * form (`{value, governs}` or a list of those) is refused with a pointer to
 * the scalar form. `null` (the whole mapping or one axis) means absent.
 */
export function parsePermissions(doc: unknown, file: string): Permissions {
  const out: Permissions = {};
  if (doc === undefined || doc === null) return out;
  if (!isPlainObject(doc)) throw new ManifestError(file, "permissions", "permissions must be a mapping");
  for (const key of Object.keys(doc)) {
    if (!isAxis(key)) {
      throw new ManifestError(file, `permissions.${key}`, `unknown permission '${key}' (known: ${AXES.join(", ")})`);
    }
    const raw = doc[key];
    if (raw === null || raw === undefined) continue;
    const field = `permissions.${key}`;
    if (isPlainObject(raw) || (Array.isArray(raw) && raw.some(isPlainObject))) {
      throw new ManifestError(
        file,
        field,
        `permissions apply to the agent and its subagents; write '${key}: <value>' (scopes were removed, see the design §3.1)`,
      );
    }
    (out as Record<string, unknown>)[key] = parseValue(key, raw, field, file);
  }
  return out;
}

function parseValue(axis: PermissionAxis, v: unknown, field: string, file: string): string | string[] {
  if (axis === "tool_deny") {
    if (!Array.isArray(v) || !v.every((t) => typeof t === "string" && t.trim() !== "")) {
      throw new ManifestError(file, field, `${field} must be a list of non-empty tool names`);
    }
    // A padded name never matches a tool: the deny would be silently dead.
    const padded = (v as string[]).find((t) => t !== t.trim());
    if (padded !== undefined) {
      throw new ManifestError(file, field, `${field}: tool name ${JSON.stringify(padded)} has leading or trailing whitespace`);
    }
    return sortedUnique(v as string[]);
  }
  if (typeof v !== "string" || !RANKS[axis].includes(v)) {
    throw new ManifestError(file, field, `${field} must be one of ${RANKS[axis].join(", ")}`);
  }
  return v;
}

/**
 * True when `next` grants nothing `prev` doesn't. Per ranked axis,
 * rank(next) <= rank(prev), where an absent axis has the widest rank; for
 * `tool_deny`, next ⊇ prev (absent is empty). So removing an axis or a
 * `tool_deny` name widens, and `narrowsOrEqual({}, p)` is true for every `p`.
 */
export function narrowsOrEqual(prev: Permissions, next: Permissions): boolean {
  const rankOf = (axis: RankedAxis, v: string | undefined): number => (v === undefined ? RANKS[axis].length - 1 : rank(axis, v));
  for (const axis of RANKED) {
    if (rankOf(axis, next[axis]) > rankOf(axis, prev[axis])) return false;
  }
  const denied = new Set(next.tool_deny ?? []);
  return (prev.tool_deny ?? []).every((t) => denied.has(t));
}

/**
 * True when some ranked axis of `next` explicitly holds its widest value
 * (`filesystem: full`, `network: allow`, `shell: allow`) and `prev` didn't
 * hold that same value explicitly. `narrowsOrEqual` ranks an unset axis as
 * the widest, so it can't tell an explicit grant from "not said" (ruling R24).
 */
export function newlyGrants(prev: Permissions, next: Permissions): boolean {
  return RANKED.some((axis) => {
    const widest = RANKS[axis][RANKS[axis].length - 1];
    return next[axis] === widest && prev[axis] !== widest;
  });
}

/**
 * Merges `next` (a later layer) over `base`, per axis. An unset side takes
 * the other. A wider `next` value is kept only with `allowWidening`;
 * otherwise `base` stays and a warning names the attempt. `tool_deny` takes
 * the union and never shrinks. Inputs are not mutated.
 */
export function mergePermissions(
  base: Permissions,
  next: Permissions,
  ctx: { layer: string; allowWidening: boolean },
): { permissions: Permissions; warnings: string[] } {
  const out: Permissions = {};
  const warnings: string[] = [];
  for (const axis of RANKED) {
    const av = base[axis];
    const bv = next[axis];
    if (av === undefined && bv === undefined) continue;
    let merged: string;
    if (av === undefined) merged = bv!;
    else if (bv === undefined) merged = av;
    else if (!ctx.allowWidening && isWider(axis, av, bv)) {
      merged = av;
      warnings.push(`${ctx.layer} tried to widen ${axis} from ${av} to ${bv}; kept ${av} (pass --allow-permission-widening)`);
    } else merged = bv;
    (out as Record<string, unknown>)[axis] = merged;
  }
  if (base.tool_deny !== undefined || next.tool_deny !== undefined) {
    out.tool_deny = sortedUnique([...(base.tool_deny ?? []), ...(next.tool_deny ?? [])]);
  }
  return { permissions: out, warnings };
}
