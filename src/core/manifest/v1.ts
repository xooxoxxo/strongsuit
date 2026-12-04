/**
 * Read-only conversion of a v1 manifest (`name`, `description`, `components`)
 * to the normalized v2 shape. v1 is never written; the result goes through
 * `parseManifestV2`, so it obeys every v2 rule.
 */

import { groupV1Hooks } from "../native-hooks.js";
import { parseManifestV2 } from "./parse.js";
import { ManifestError, type ManifestV2 } from "./types.js";

export const V1_TOP_KEYS: readonly string[] = ["version", "name", "description", "components"];
const COMPONENT_KEYS = new Set(["skills", "commands", "agents", "rules", "claudemd", "mcp", "plugins", "hooks"]);
/** Claude-only in v1; carried in `x-claude` (hooks grouped into Claude's settings shape). */
const CLAUDE_ONLY = ["hooks", "plugins", "claudemd"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * v1 `components.mcp` is a list of `{name, ...entry}`. It becomes the v2 map.
 * Two entries whose names match (ignoring case) are refused, naming both.
 * The entry itself is left for the v2 MCP parser to validate.
 */
function convertMcpList(list: unknown, file: string): Record<string, unknown> {
  if (!Array.isArray(list)) {
    throw new ManifestError(file, "components.mcp", "components.mcp must be a list of servers");
  }
  const out: Record<string, unknown> = {};
  const seen = new Map<string, { name: string; i: number }>();
  list.forEach((entry, i) => {
    const at = `components.mcp[${i}]`;
    if (!isPlainObject(entry)) throw new ManifestError(file, at, `${at} must be a mapping`);
    const { name, ...rest } = entry;
    if (typeof name !== "string" || name.trim() === "") {
      throw new ManifestError(file, `${at}.name`, `${at}: 'name' must be a non-empty string`);
    }
    const prev = seen.get(name.toLowerCase());
    if (prev !== undefined) {
      const same = prev.name === name ? "" : ` (same as '${prev.name}' ignoring case)`;
      throw new ManifestError(
        file,
        at,
        `duplicate MCP server '${name}'${same}: components.mcp[${prev.i}] and ${at}`,
      );
    }
    seen.set(name.toLowerCase(), { name, i });
    out[name] = rest;
  });
  return out;
}

/** Converts a v1 document. Each Claude-only field moved to `x-claude` adds a warning. */
export function convertV1ToV2(v1: unknown, file: string): { manifest: ManifestV2; warnings: string[] } {
  if (!isPlainObject(v1)) throw new ManifestError(file, "", "manifest must be a mapping");
  for (const key of Object.keys(v1)) {
    if (!V1_TOP_KEYS.includes(key)) {
      throw new ManifestError(file, key, `unknown field '${key}' in a v1 manifest`);
    }
  }
  if (has(v1, "version") && v1.version !== 1) {
    throw new ManifestError(file, "version", "a v1 manifest has 'version: 1' or no version");
  }

  const doc: Record<string, unknown> = { version: 2 };
  if (has(v1, "name")) doc.name = v1.name;
  if (has(v1, "description") && v1.description !== null) doc.description = v1.description;

  const warnings: string[] = [];
  const comps = v1.components;
  if (comps !== undefined && comps !== null) {
    if (!isPlainObject(comps)) {
      throw new ManifestError(file, "components", "components must be a mapping");
    }
    for (const key of Object.keys(comps)) {
      if (!COMPONENT_KEYS.has(key)) {
        throw new ManifestError(file, `components.${key}`, `unknown field 'components.${key}'`);
      }
    }
    for (const kind of ["skills", "commands", "agents", "rules"] as const) {
      if (has(comps, kind) && comps[kind] !== null) doc[kind] = comps[kind];
    }
    if (has(comps, "mcp") && comps.mcp !== null) doc.mcp = convertMcpList(comps.mcp, file);
    const claude: Record<string, unknown> = {};
    for (const key of CLAUDE_ONLY) {
      if (!has(comps, key) || comps[key] === null) continue;
      claude[key] = key === "hooks" ? groupV1Hooks(comps[key], file) : comps[key];
      warnings.push(`${key} is Claude-only in v1; moved to x-claude`);
    }
    if (Object.keys(claude).length > 0) doc["x-claude"] = claude;
  }

  return { manifest: parseManifestV2(doc, file), warnings };
}
