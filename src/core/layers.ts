/**
 * Layer resolution: a suit spec like `base+neon-db+review` expands through
 * `extends` (depth-first, base first) and the layers merge, in order, into one
 * resolved suit. Restrictions fail closed: a later layer cannot silently widen
 * permissions, `inherit` or `auto_swap` (decision Q5).
 */

import { canonicalJson } from "./hash.js";
import { hookOccurrenceIds } from "./manifest/hooks.js";
import { mergePermissions } from "./manifest/permissions.js";
import { nativeHookElements, nativeHookIds } from "./native-hooks.js";
import { checkName, type Harness, type HookV2, type ManifestV2, type McpServerV2 } from "./manifest/types.js";

/**
 * What a loader returns for one layer. `hookIds`, when given, is parallel to
 * `manifest.hooks`, and `xHookIds[h]` to the native hooks of `x-<h>`
 * (`nativeHookElements`); both are used verbatim.
 */
export interface LoadedLayer {
  manifest: ManifestV2;
  hookIds?: string[];
  xHookIds?: Partial<Record<Harness, string[]>>;
}
export type LayerLoader = (name: string) => LoadedLayer;

export interface ResolveOptions {
  strict?: boolean;
  allowPermissionWidening?: boolean;
}

export interface ResolvedSuit {
  /** Layer names joined with `+`. */
  id: string;
  layers: string[];
  /** Merged manifest; `name` is `id` and `extends` is empty. */
  manifest: ManifestV2;
  /** `"skills:foo"`, `"commands:…"`, `"agents:…"`, `"rules:…"`, `"mcp:gh"` → the layer it comes from. */
  origins: Record<string, string>;
  /** The same key's earlier layers, oldest first. */
  alsoIn: Record<string, string[]>;
  /** Parallel to `manifest.hooks`. */
  hookOrigins: { layer: string; id: string }[];
  /** Per harness, parallel to the merged `x-<h>.hooks` elements: each one's `<layer>.<n>` id, from the layer that set it. */
  xHookIds: Partial<Record<Harness, string[]>>;
  warnings: string[];
}

export class XMergeConflictError extends Error {
  constructor(
    public path: string,
    message: string,
  ) {
    super(message);
    this.name = "XMergeConflictError";
  }
}

export class LayerCycleError extends Error {
  constructor(public cycle: string[]) {
    super(`extends cycle: ${cycle.join(" → ")}`);
    this.name = "LayerCycleError";
  }
}

/** Splits `a+b+c` into layer names; every part must be a valid name. */
export function parseLayerSpec(spec: string): string[] {
  const parts = spec.split("+");
  return parts.map((part) => {
    if (part === "") throw new Error(`invalid suit spec '${spec}': empty layer name`);
    return checkName(part, "layer", `suit spec '${spec}'`);
  });
}

interface Placed {
  name: string;
  loaded: LoadedLayer;
}

function expand(names: string[], load: LayerLoader, softError: (message: string) => void): Placed[] {
  const placed: Placed[] = [];
  const placedNames = new Set<string>();
  const stack: string[] = [];

  const visit = (name: string): void => {
    const at = stack.indexOf(name);
    if (at >= 0) throw new LayerCycleError([...stack.slice(at), name]);
    if (placedNames.has(name)) return;
    const loaded = load(name);
    stack.push(name);
    for (const parent of loaded.manifest.extends) visit(parent);
    stack.pop();
    placedNames.add(name);
    placed.push({ name, loaded });
  };

  const listed = new Set<string>();
  for (const name of names) {
    if (listed.has(name)) {
      softError(`layer '${name}' listed twice; used once`);
      continue;
    }
    listed.add(name);
    visit(name);
  }
  return placed;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep copy of a JSON-like value with null-prototype objects, so a key such as
 * `__proto__` stays an own data key and can never reach Object.prototype.
 */
function safeCopy(v: unknown, at: string): unknown {
  if (Array.isArray(v)) return v.map((e, i) => safeCopy(e, `${at}[${i}]`));
  if (v !== null && typeof v === "object") {
    if (!isPlainObject(v)) throw new XMergeConflictError(at, `${at}: not a plain mapping`);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(v)) {
      Object.defineProperty(out, key, {
        value: safeCopy(v[key], `${at}.${key}`),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return v;
}

/** Merges `next` into the null-prototype mapping `into` (mutated; it is our own copy). */
function mergeX(into: Record<string, unknown>, next: Record<string, unknown>, at: string, layer: string): void {
  for (const key of Object.keys(next)) {
    const path = `${at}.${key}`;
    const nv = next[key];
    if (!Object.prototype.hasOwnProperty.call(into, key)) {
      Object.defineProperty(into, key, { value: safeCopy(nv, path), enumerable: true, writable: true, configurable: true });
      continue;
    }
    const cur = into[key];
    if (isPlainObject(cur) && isPlainObject(nv)) {
      mergeX(cur, nv, path, layer);
      continue;
    }
    if (!same(cur, nv)) {
      throw new XMergeConflictError(path, `${path}: ${layer} sets a different value than an earlier layer`);
    }
  }
}

const FILE_KINDS = ["skills", "commands", "agents"] as const;
type ScalarField = "model" | "gateway" | "control_server" | "description";
const SCALAR_FIELDS: readonly ScalarField[] = ["model", "gateway", "control_server", "description"];

/** Q5: the wide value of each visibility field, and the narrow value an omission counts as. */
const VISIBILITY = {
  inherit: { wide: "ambient", narrow: "exclusive" },
  auto_swap: { wide: "allow", narrow: "deny" },
} as const;

/**
 * Expands `names` through `extends` and merges the layers in order. Throws
 * `LayerCycleError` on a cycle, `XMergeConflictError` on a differing `x`
 * value, and (with `strict`) on any clash or widening that would only warn.
 */
export function resolveLayers(names: string[], load: LayerLoader, opts: ResolveOptions = {}): ResolvedSuit {
  if (names.length === 0) throw new Error("no layers to resolve");
  const strict = opts.strict === true;
  const allowWidening = opts.allowPermissionWidening === true;
  const warnings: string[] = [];
  const softError = (message: string): void => {
    if (strict) throw new Error(message);
    warnings.push(message);
  };
  const placed = expand(names, load, softError);
  const layers = placed.map((p) => p.name);
  const id = layers.join("+");

  const origins: Record<string, string> = Object.create(null);
  const alsoIn: Record<string, string[]> = Object.create(null);
  const lists: Record<(typeof FILE_KINDS)[number] | "rules", string[]> = {
    skills: [],
    commands: [],
    agents: [],
    rules: [],
  };
  const tags: string[] = [];
  const mcp: Record<string, McpServerV2> = Object.create(null);
  const hooks: HookV2[] = [];
  const hookOrigins: { layer: string; id: string }[] = [];
  const x: Partial<Record<Harness, Record<string, unknown>>> = Object.create(null);
  /** Per harness: each event's ids (map form), or the list's ids (list form), from the first layer that set it. */
  const nativeIds: Partial<Record<Harness, { events: Record<string, string[]>; list?: string[] }>> = Object.create(null);
  let permissions: ManifestV2["permissions"] = {};
  const scalars: Partial<Record<ScalarField, { value: unknown; layer: string }>> = {};
  const visibility: { inherit?: string; auto_swap?: string } = {};

  /** Folded `<kind>:<lowercased name>` → the first-seen spelling of that name. */
  const spelling: Record<string, string> = Object.create(null);
  /**
   * Claims `<kind>:<name>` for `layer`. Names that differ only by case are the
   * same key: the first-seen spelling is kept, and a case variant is a named
   * clash (strict refuses). Returns the kept spelling and the earlier layer, if any.
   */
  const claim = (kind: string, name: string, layer: string): { shown: string; prev?: string } => {
    const folded = `${kind}:${name.toLowerCase()}`;
    const shown = (spelling[folded] ??= name);
    const key = `${kind}:${shown}`;
    const prev = origins[key];
    if (prev !== undefined) {
      if (shown !== name) {
        softError(
          `${kind} '${name}' in ${layer} differs only by case from '${shown}' in ${prev}; treated as the same name '${shown}'`,
        );
      }
      (alsoIn[key] ??= []).push(prev);
    }
    origins[key] = layer;
    return prev === undefined ? { shown } : { shown, prev };
  };

  placed.forEach(({ name: layer, loaded }, index) => {
    const m = loaded.manifest;

    for (const kind of FILE_KINDS) {
      for (const item of m[kind]) {
        const { shown, prev } = claim(kind, item, layer);
        if (prev === undefined) lists[kind].push(shown);
      }
    }
    for (const rule of m.rules) {
      const { shown, prev } = claim("rules", rule, layer);
      if (prev !== undefined) lists.rules.splice(lists.rules.indexOf(shown), 1);
      lists.rules.push(shown);
    }

    for (const tag of m.tags) if (!tags.includes(tag)) tags.push(tag);

    for (const server of Object.keys(m.mcp)) {
      const { shown, prev } = claim("mcp", server, layer);
      if (prev !== undefined && !same(mcp[shown], m.mcp[server])) {
        softError(`mcp server '${shown}' differs between ${prev} and ${layer}; using ${layer}'s`);
      }
      mcp[shown] = m.mcp[server];
    }

    const ids = loaded.hookIds ?? hookOccurrenceIds(layer, m.hooks);
    if (ids.length !== m.hooks.length) {
      throw new Error(`${layer}: hookIds has ${ids.length} entries for ${m.hooks.length} hooks`);
    }
    m.hooks.forEach((h, i) => {
      hooks.push(h);
      hookOrigins.push({ layer, id: ids[i] });
    });

    for (const field of SCALAR_FIELDS) {
      const value = m[field];
      if (value === undefined) continue;
      const prev = scalars[field];
      if (prev !== undefined && field !== "description" && !same(prev.value, value)) {
        softError(`${field} differs between ${prev.layer} and ${layer}; using ${layer}'s`);
      }
      scalars[field] = { value, layer };
    }

    for (const field of ["inherit", "auto_swap"] as const) {
      const next = m[field];
      if (next === undefined) continue;
      const { wide, narrow } = VISIBILITY[field];
      const cur = visibility[field] ?? narrow;
      // The first layer sets the baseline; only a later layer can widen it.
      if (index > 0 && next === wide && cur !== wide && !allowWidening) {
        softError(
          `${layer} tried to widen ${field} from ${cur} to ${next}; kept ${cur} (pass --allow-permission-widening)`,
        );
      } else visibility[field] = next;
    }

    const merged = mergePermissions(permissions, m.permissions, { layer, allowWidening });
    if (strict && merged.warnings.length > 0) throw new Error(merged.warnings.join("\n"));
    warnings.push(...merged.warnings);
    permissions = merged.permissions;

    for (const harness of Object.keys(m.x) as Harness[]) {
      const block = m.x[harness];
      if (block === undefined) continue;
      const at = `x-${harness}`;
      if (!isPlainObject(block)) throw new XMergeConflictError(at, `${at}: not a mapping`);
      const into = (x[harness] ??= Object.create(null) as Record<string, unknown>);
      mergeX(into, block, at, layer);
      if (!Object.prototype.hasOwnProperty.call(block, "hooks")) continue;
      // The merge above refused a different list at the same key, so a kept id names the same hook.
      const own = loaded.xHookIds?.[harness] ?? nativeHookIds(layer, block.hooks);
      const elements = nativeHookElements(block.hooks);
      if (own.length !== elements.length) {
        throw new Error(`${layer}: xHookIds has ${own.length} entries for ${elements.length} x-${harness} hooks`);
      }
      const ids = (nativeIds[harness] ??= { events: Object.create(null) as Record<string, string[]> });
      if (Array.isArray(block.hooks)) ids.list ??= own;
      const byEvent: Record<string, string[]> = Object.create(null);
      elements.forEach((e, i) => {
        if (e.event !== undefined) (byEvent[e.event] ??= []).push(own[i]);
      });
      for (const event of Object.keys(byEvent)) ids.events[event] ??= byEvent[event];
    }
  });

  const xHookIds: Partial<Record<Harness, string[]>> = Object.create(null);
  for (const harness of Object.keys(nativeIds) as Harness[]) {
    const ids = nativeIds[harness]!;
    const hooks = x[harness]?.hooks;
    const next: Record<string, number> = Object.create(null);
    let inList = 0;
    xHookIds[harness] = nativeHookElements(hooks).map((e) => {
      if (e.event === undefined) return ids.list![inList++];
      const at = next[e.event] ?? 0;
      next[e.event] = at + 1;
      return ids.events[e.event][at];
    });
  }

  const manifest: ManifestV2 = {
    version: 2,
    name: id,
    tags,
    extends: [],
    skills: lists.skills,
    commands: lists.commands,
    agents: lists.agents,
    rules: lists.rules,
    mcp,
    hooks,
    permissions,
    x,
  };
  if (scalars.description) manifest.description = scalars.description.value as string;
  if (scalars.model) manifest.model = scalars.model.value as ManifestV2["model"];
  if (scalars.gateway) manifest.gateway = scalars.gateway.value as boolean;
  if (scalars.control_server) manifest.control_server = scalars.control_server.value as boolean;
  if (visibility.inherit === "ambient") manifest.inherit = "ambient";
  if (visibility.auto_swap !== undefined) manifest.auto_swap = visibility.auto_swap as "allow" | "deny";

  return { id, layers, manifest, origins, alsoIn, hookOrigins, xHookIds, warnings };
}
