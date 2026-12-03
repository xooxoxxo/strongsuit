/**
 * Portable permissions of a v2 manifest. Each axis holds a value per governed
 * scope; merging is per axis and per scope, and a restriction is never widened
 * silently (principle 7: restrictions fail closed).
 */

import { ManifestError } from "./types.js";

export type PermissionScope = "agent" | "subagents" | "mcp" | "hooks";
export const ALL_SCOPES: readonly PermissionScope[] = ["agent", "subagents", "mcp", "hooks"];
export type Scoped<V> = Partial<Record<PermissionScope, V>>;

export interface Permissions {
  filesystem?: Scoped<"read-only" | "workspace-write" | "full">;
  network?: Scoped<"deny" | "allow">;
  shell?: Scoped<"deny" | "prompt" | "allow">;
  /** Each list is sorted and deduped. */
  tool_deny?: Scoped<string[]>;
}
export type PermissionAxis = keyof Permissions;
type RankedAxis = Exclude<PermissionAxis, "tool_deny">;

/** Values of each ranked axis, narrowest first. */
const RANKS: Record<RankedAxis, readonly string[]> = {
  filesystem: ["read-only", "workspace-write", "full"],
  network: ["deny", "allow"],
  shell: ["deny", "prompt", "allow"],
};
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
 * Validates and normalizes the `permissions` mapping. Per axis it accepts a
 * scalar (all scopes), `{value, governs}`, or a list of those whose scopes may
 * not overlap. For `tool_deny` the scalar is a list of tool names, so a list
 * is the scalar form when its elements are strings and the scoped form when
 * they are objects. `null` (the whole mapping or one axis) means absent.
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
    const scoped = parseAxis(key, raw, field, file);
    if (scoped !== null) (out as Record<string, unknown>)[key] = scoped;
  }
  return out;
}

function parseAxis(axis: PermissionAxis, raw: unknown, field: string, file: string): Scoped<unknown> | null {
  const isScalar =
    axis === "tool_deny" ? Array.isArray(raw) && raw.every((e) => typeof e === "string") : typeof raw === "string";
  if (isScalar) {
    const value = parseValue(axis, raw, field, file);
    const all: Scoped<unknown> = {};
    for (const scope of ALL_SCOPES) all[scope] = cloneValue(value);
    return all;
  }
  if (isPlainObject(raw)) return parseEntries(axis, [raw], field, file);
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    if (!raw.every(isPlainObject)) {
      throw new ManifestError(
        file,
        field,
        `${field}: a list must hold only {value, governs} entries${axis === "tool_deny" ? " or only tool names" : ""}`,
      );
    }
    return parseEntries(axis, raw, field, file);
  }
  throw new ManifestError(file, field, `${field} must be ${describeScalar(axis)}, {value, governs}, or a list of {value, governs}`);
}

function parseEntries(
  axis: PermissionAxis,
  entries: Record<string, unknown>[],
  field: string,
  file: string,
): Scoped<unknown> {
  const out: Scoped<unknown> = {};
  entries.forEach((entry, i) => {
    const at = entries.length > 1 ? `${field}[${i}]` : field;
    for (const key of Object.keys(entry)) {
      if (key !== "value" && key !== "governs") {
        throw new ManifestError(file, at, `${at}: unknown field '${key}' (expected value, governs)`);
      }
    }
    const value = parseValue(axis, entry.value, `${at}.value`, file);
    const governs = entry.governs;
    if (!Array.isArray(governs) || governs.length === 0) {
      throw new ManifestError(file, `${at}.governs`, `${at}.governs must be a non-empty list of scopes (${ALL_SCOPES.join(", ")})`);
    }
    const seen = new Set<string>();
    for (const scope of governs) {
      if (typeof scope !== "string" || !(ALL_SCOPES as readonly string[]).includes(scope)) {
        throw new ManifestError(file, `${at}.governs`, `${at}.governs: unknown scope '${String(scope)}' (known: ${ALL_SCOPES.join(", ")})`);
      }
      if (seen.has(scope)) {
        throw new ManifestError(file, `${at}.governs`, `${at}.governs: duplicate scope '${scope}'`);
      }
      seen.add(scope);
      const s = scope as PermissionScope;
      if (Object.prototype.hasOwnProperty.call(out, s)) {
        throw new ManifestError(file, field, `${field}: entries overlap on scope '${s}'`);
      }
      out[s] = cloneValue(value);
    }
  });
  return out;
}

function parseValue(axis: PermissionAxis, v: unknown, field: string, file: string): unknown {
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

function describeScalar(axis: PermissionAxis): string {
  return axis === "tool_deny" ? "a list of tool names" : `one of ${RANKS[axis].join(", ")}`;
}

function cloneValue<V>(v: V): V {
  return (Array.isArray(v) ? [...v] : v) as V;
}

/**
 * Merges `next` (a later layer) over `base`, per axis and per scope. An unset
 * side takes the other. A wider `next` value is kept only with
 * `allowWidening`; otherwise `base` stays and a warning names the attempt.
 * `tool_deny` takes the union per scope and never shrinks. Inputs are not mutated.
 */
export function mergePermissions(
  base: Permissions,
  next: Permissions,
  ctx: { layer: string; allowWidening: boolean },
): { permissions: Permissions; warnings: string[] } {
  const out: Permissions = {};
  const warnings: string[] = [];
  for (const axis of AXES) {
    const a = base[axis] as Scoped<string | string[]> | undefined;
    const b = next[axis] as Scoped<string | string[]> | undefined;
    if (a === undefined && b === undefined) continue;
    const merged: Scoped<string | string[]> = {};
    for (const scope of ALL_SCOPES) {
      const av = a?.[scope];
      const bv = b?.[scope];
      if (av === undefined && bv === undefined) continue;
      if (av === undefined) merged[scope] = cloneValue(bv!);
      else if (bv === undefined) merged[scope] = cloneValue(av);
      else if (axis === "tool_deny") merged[scope] = sortedUnique([...(av as string[]), ...(bv as string[])]);
      else if (!ctx.allowWidening && isWider(axis, av as string, bv as string)) {
        merged[scope] = av;
        warnings.push(
          `${ctx.layer} tried to widen ${axis} for ${scope} from ${av} to ${bv}; kept ${av} (pass --allow-permission-widening)`,
        );
      } else merged[scope] = bv;
    }
    (out as Record<string, unknown>)[axis] = merged;
  }
  return { permissions: out, warnings };
}
