import {
  checkName,
  checkNameList,
  HARNESSES,
  type Harness,
  type HookV2,
  ManifestError,
  type ManifestV2,
  type McpServerV2,
  type ModelSpec,
  type Permissions,
} from "./types.js";

const TOP_KEYS = new Set([
  "version",
  "name",
  "description",
  "tags",
  "extends",
  "inherit",
  "gateway",
  "control_server",
  "auto_swap",
  "skills",
  "commands",
  "agents",
  "rules",
  "mcp",
  "hooks",
  "model",
  "permissions",
]);

const FILE_KINDS = ["skills", "commands", "agents", "rules"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Validates and normalizes a v2 manifest document (already loaded from YAML).
 * Absent optional fields are omitted, never set to `undefined`.
 */
export function parseManifestV2(doc: unknown, file: string): ManifestV2 {
  if (!isPlainObject(doc)) {
    throw new ManifestError(file, "", "manifest must be a mapping");
  }

  const x: Partial<Record<Harness, Record<string, unknown>>> = Object.create(null);
  for (const key of Object.keys(doc)) {
    if (key.startsWith("x-")) {
      const harness = key.slice(2);
      if (!(HARNESSES as readonly string[]).includes(harness)) {
        throw new ManifestError(file, key, `unknown harness '${harness}' in '${key}' (known: ${HARNESSES.join(", ")})`);
      }
      const block = doc[key];
      if (!isPlainObject(block)) {
        throw new ManifestError(file, key, `${key} must be an object`);
      }
      x[harness as Harness] = block;
    } else if (!TOP_KEYS.has(key)) {
      throw new ManifestError(file, key, `unknown field '${key}'`);
    }
  }

  if (doc.version !== 2) {
    throw new ManifestError(file, "version", "version must be 2");
  }
  if (!has(doc, "name")) {
    throw new ManifestError(file, "name", "required field 'name' is missing");
  }

  const out: ManifestV2 = {
    version: 2,
    name: checkName(doc.name, "name", file),
    tags: parseTags(doc.tags, file),
    extends: parseExtends(doc.extends, file),
    skills: [],
    commands: [],
    agents: [],
    rules: [],
    mcp: stubMcp(doc.mcp, file),
    hooks: stubHooks(doc.hooks, file),
    permissions: stubPermissions(doc.permissions, file),
    x,
  };

  if (has(doc, "description") && doc.description !== null) {
    if (typeof doc.description !== "string") {
      throw new ManifestError(file, "description", "description must be a string");
    }
    out.description = doc.description;
  }
  if (has(doc, "inherit")) {
    if (doc.inherit !== "ambient") {
      throw new ManifestError(file, "inherit", "inherit must be 'ambient' when set");
    }
    out.inherit = "ambient";
  }
  for (const key of ["gateway", "control_server"] as const) {
    if (has(doc, key)) {
      if (typeof doc[key] !== "boolean") {
        throw new ManifestError(file, key, `${key} must be true or false`);
      }
      out[key] = doc[key];
    }
  }
  if (has(doc, "auto_swap")) {
    if (doc.auto_swap !== "allow" && doc.auto_swap !== "deny") {
      throw new ManifestError(file, "auto_swap", "auto_swap must be 'allow' or 'deny'");
    }
    out.auto_swap = doc.auto_swap;
  }
  for (const kind of FILE_KINDS) {
    if (has(doc, kind)) out[kind] = checkNameList(doc[kind], kind, file);
  }
  if (has(doc, "model")) {
    out.model = stubModel(doc.model, file);
  }
  return out;
}

function parseTags(v: unknown, file: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    throw new ManifestError(file, "tags", "tags must be a list of strings");
  }
  return v.map((tag) => {
    if (typeof tag !== "string" || tag.trim() === "") {
      throw new ManifestError(file, "tags", "tags must contain only non-empty strings");
    }
    return tag;
  });
}

function parseExtends(v: unknown, file: string): string[] {
  if (v === undefined || v === null) return [];
  return checkNameList(typeof v === "string" ? [v] : v, "extends", file);
}

// Stubs until Tasks 4 (mcp), 6 (permissions) and 7 (hooks, model) land.
// They accept only empty values and refuse anything they can't check yet:
// silently dropping a restriction would fail open.

function stubMcp(v: unknown, file: string): Record<string, McpServerV2> {
  if (v !== undefined && v !== null) {
    if (!isPlainObject(v)) throw new ManifestError(file, "mcp", "mcp must be a map of server name to server");
    if (Object.keys(v).length > 0) throw new ManifestError(file, "mcp", "mcp servers are not supported yet");
  }
  return Object.create(null) as Record<string, McpServerV2>;
}

function stubHooks(v: unknown, file: string): HookV2[] {
  if (v !== undefined && v !== null) {
    if (!Array.isArray(v)) throw new ManifestError(file, "hooks", "hooks must be a list");
    if (v.length > 0) throw new ManifestError(file, "hooks", "hooks are not supported yet");
  }
  return [];
}

function stubPermissions(v: unknown, file: string): Permissions {
  if (v !== undefined && v !== null) {
    if (!isPlainObject(v)) throw new ManifestError(file, "permissions", "permissions must be a mapping");
    if (Object.keys(v).length > 0) throw new ManifestError(file, "permissions", "permissions are not supported yet");
  }
  return {};
}

function stubModel(_v: unknown, file: string): ModelSpec {
  throw new ManifestError(file, "model", "model is not supported yet");
}
