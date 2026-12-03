/** Normalized manifest v2 shape, its errors, and the shared name rules. */

export const HARNESSES = ["claude", "codex", "agy", "gemini", "cursor", "opencode", "pi"] as const;
export type Harness = (typeof HARNESSES)[number];

export type FileKind = "skills" | "commands" | "agents" | "rules";

// Stubs. Each is replaced by an `import type` once its task lands:
// McpServerV2 from ./mcp.js (Task 4), HookV2 from ./hooks.js (Task 7),
// ModelSpec from ./model.js (Task 7), Permissions from ./permissions.js (Task 6).
export type McpServerV2 = Record<string, unknown>;
export type HookV2 = Record<string, unknown>;
export type ModelSpec = Record<string, unknown>;
export type Permissions = Record<string, unknown>;

export interface ManifestV2 {
  version: 2;
  name: string;
  description?: string;
  tags: string[];
  extends: string[];
  inherit?: "ambient";
  gateway?: boolean;
  control_server?: boolean;
  auto_swap?: "allow" | "deny";
  skills: string[];
  commands: string[];
  agents: string[];
  rules: string[];
  /** Keyed by server name; built with `Object.create(null)`. */
  mcp: Record<string, McpServerV2>;
  hooks: HookV2[];
  model?: ModelSpec;
  permissions: Permissions;
  /** `x-<harness>` blocks, keyed by harness. */
  x: Partial<Record<Harness, Record<string, unknown>>>;
}

export class ManifestError extends Error {
  constructor(
    public file: string,
    public field: string,
    message: string,
  ) {
    super(`${file}: ${message}`);
    this.name = "ManifestError";
  }
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Validates a suit, component or MCP server name. Refuses anything outside
 * NAME_RE, a trailing `.`, and Windows device names (any case). Windows also
 * treats `CON.txt` as the device, so the part before the first `.` is checked.
 */
export function checkName(name: unknown, field: string, file: string): string {
  if (typeof name !== "string") {
    throw new ManifestError(file, field, `${field} must be a name string`);
  }
  if (!NAME_RE.test(name)) {
    throw new ManifestError(
      file,
      field,
      `${field}: invalid name '${name}' (letters, digits, '.', '_', '-'; starts with a letter or digit; at most 128 characters)`,
    );
  }
  if (name.endsWith(".")) {
    throw new ManifestError(file, field, `${field}: name '${name}' must not end with '.'`);
  }
  if (DEVICE_RE.test(name.split(".")[0])) {
    throw new ManifestError(file, field, `${field}: name '${name}' is a reserved Windows device name`);
  }
  return name;
}

/** Validates a list of names; also refuses two names that differ only by case. */
export function checkNameList(names: unknown, field: string, file: string): string[] {
  if (!Array.isArray(names)) {
    throw new ManifestError(file, field, `${field} must be a list of names`);
  }
  const seen = new Map<string, string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = checkName(raw, field, file);
    const folded = name.toLowerCase();
    const prev = seen.get(folded);
    if (prev !== undefined) {
      throw new ManifestError(file, field, `${field}: duplicate name '${name}' (same as '${prev}' ignoring case)`);
    }
    seen.set(folded, name);
    out.push(name);
  }
  return out;
}
