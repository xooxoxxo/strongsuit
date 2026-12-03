/**
 * The on-disk YAML form of a v2 manifest. Independent of the normalized
 * TypeScript shape: `parseManifestV2(serializeManifestV2(m))` equals `m`.
 */

import type { HookV2 } from "./hooks.js";
import type { McpServerV2 } from "./mcp.js";
import type { ModelSpec } from "./model.js";
import { ALL_SCOPES, type PermissionAxis, type Permissions, type Scoped } from "./permissions.js";
import { HARNESSES, type ManifestV2 } from "./types.js";

const TIERS: readonly string[] = ["fast", "balanced", "reasoning"];
const AXES: readonly PermissionAxis[] = ["filesystem", "network", "shell", "tool_deny"];

function own<T>(obj: Partial<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function plainMap(m: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(m)) out[k] = m[k];
  return out;
}

function serializeMcp(entry: McpServerV2): Record<string, unknown> {
  if (entry.transport === "stdio") {
    const out: Record<string, unknown> = { type: "stdio", command: entry.command };
    if (entry.args.length > 0) out.args = [...entry.args];
    if (Object.keys(entry.env).length > 0) out.env = plainMap(entry.env);
    if (entry.cwd !== undefined) out.cwd = entry.cwd;
    if (entry.gateway !== undefined) out.gateway = entry.gateway;
    return out;
  }
  const out: Record<string, unknown> = { type: entry.transport, url: entry.url };
  if (Object.keys(entry.headers).length > 0) out.headers = plainMap(entry.headers);
  return out;
}

function serializeHook(h: HookV2): Record<string, unknown> {
  const out: Record<string, unknown> = { event: h.event };
  if (h.matcher !== undefined) out.matcher = h.matcher;
  out.command = h.command;
  if (h.timeout !== undefined) out.timeout = h.timeout;
  // Required is the default, so only `optional: true` is written.
  if (h.optional) out.optional = true;
  return out;
}

function serializeModel(spec: ModelSpec): string | Record<string, string> {
  if ("tier" in spec) return spec.tier;
  if ("single" in spec) {
    // A single model named like a tier would read back as that tier.
    if (TIERS.includes(spec.single)) {
      throw new Error(`model: '${spec.single}' is a tier name, so it can't be stored as a single model`);
    }
    return spec.single;
  }
  const out: Record<string, string> = {};
  for (const h of HARNESSES) {
    const model = own(spec.perHarness, h);
    if (model !== undefined) out[h] = model;
  }
  return out;
}

/** Scalar when all four scopes share one value; otherwise `{value, governs}` groups in scope order. */
function serializeAxis(scoped: Scoped<string | string[]>): unknown {
  const groups: { key: string; value: string | string[]; governs: string[] }[] = [];
  for (const scope of ALL_SCOPES) {
    const value = own(scoped, scope);
    if (value === undefined) continue;
    const key = JSON.stringify(value);
    const group = groups.find((g) => g.key === key);
    if (group) group.governs.push(scope);
    else groups.push({ key, value, governs: [scope] });
  }
  if (groups.length === 0) return undefined;
  const copy = (v: string | string[]) => (Array.isArray(v) ? [...v] : v);
  if (groups.length === 1 && groups[0].governs.length === ALL_SCOPES.length) return copy(groups[0].value);
  const entries = groups.map((g) => ({ value: copy(g.value), governs: g.governs }));
  return entries.length === 1 ? entries[0] : entries;
}

function serializePermissions(p: Permissions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const axis of AXES) {
    const scoped = p[axis] as Scoped<string | string[]> | undefined;
    if (scoped === undefined) continue;
    const value = serializeAxis(scoped);
    if (value !== undefined) out[axis] = value;
  }
  return out;
}

/**
 * The YAML-ready document for a v2 manifest: `x` → `x-<harness>`, transport →
 * `type`, ModelSpec → string or map, scoped permissions → compact form, and
 * empty defaults omitted. Every map in the result has the plain prototype.
 */
export function serializeManifestV2(m: ManifestV2): Record<string, unknown> {
  const out: Record<string, unknown> = { version: 2, name: m.name };
  if (m.description !== undefined) out.description = m.description;
  if (m.tags.length > 0) out.tags = [...m.tags];
  if (m.extends.length > 0) out.extends = [...m.extends];
  if (m.inherit !== undefined) out.inherit = m.inherit;
  if (m.gateway !== undefined) out.gateway = m.gateway;
  if (m.control_server !== undefined) out.control_server = m.control_server;
  if (m.auto_swap !== undefined) out.auto_swap = m.auto_swap;
  for (const kind of ["skills", "commands", "agents", "rules"] as const) {
    if (m[kind].length > 0) out[kind] = [...m[kind]];
  }
  const names = Object.keys(m.mcp);
  if (names.length > 0) {
    const mcp: Record<string, unknown> = {};
    for (const name of names) mcp[name] = serializeMcp(m.mcp[name]);
    out.mcp = mcp;
  }
  if (m.hooks.length > 0) out.hooks = m.hooks.map(serializeHook);
  if (m.model !== undefined) out.model = serializeModel(m.model);
  const permissions = serializePermissions(m.permissions);
  if (Object.keys(permissions).length > 0) out.permissions = permissions;
  for (const h of HARNESSES) {
    const block = own(m.x, h);
    if (block !== undefined) out[`x-${h}`] = block;
  }
  return out;
}
