/** MCP server entries of a v2 manifest: the `mcp` map, keyed by server name. */

import { checkNameList, ManifestError } from "./types.js";

export type McpServerV2 =
  | { transport: "stdio"; command: string; args: string[]; env: Record<string, string>; cwd?: string; gateway?: boolean }
  | { transport: "http" | "sse" | "ws"; url: string; headers: Record<string, string> };

const TRANSPORTS = ["stdio", "http", "sse", "ws"] as const;
const ENTRY_KEYS = new Set(["type", "command", "args", "env", "cwd", "gateway", "url", "headers"]);
const STDIO_ONLY = ["args", "env", "cwd", "gateway"] as const;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// RFC 9110 token characters.
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Stub for the secret-reference check: every `${` must close with a `}` and
 * name something. Task 5 replaces this with the real `parseSecretRefs`.
 */
function checkRefs(value: string, field: string, file: string): void {
  let i = value.indexOf("${");
  while (i !== -1) {
    const end = value.indexOf("}", i + 2);
    if (end === -1) throw new ManifestError(file, field, `${field}: unterminated '\${' in '${value}'`);
    if (end === i + 2) throw new ManifestError(file, field, `${field}: empty '\${}' in '${value}'`);
    i = value.indexOf("${", end + 1);
  }
}

function nonEmptyString(v: unknown, field: string, key: string, file: string): string {
  if (typeof v !== "string" || v.trim() === "") {
    throw new ManifestError(file, `${field}.${key}`, `${field}: '${key}' must be a non-empty string`);
  }
  return v;
}

function stringMap(
  v: unknown,
  field: string,
  key: "env" | "headers",
  nameRe: RegExp,
  file: string,
): Record<string, string> {
  if (!isPlainObject(v)) {
    throw new ManifestError(file, `${field}.${key}`, `${field}: '${key}' must be a mapping of name to string`);
  }
  const out: Record<string, string> = Object.create(null);
  for (const name of Object.keys(v)) {
    const at = `${field}.${key}.${name}`;
    if (!nameRe.test(name)) {
      throw new ManifestError(file, at, `${field}: invalid ${key === "env" ? "env" : "header"} name '${name}'`);
    }
    const val = v[name];
    if (typeof val !== "string") throw new ManifestError(file, at, `${at} must be a string`);
    checkRefs(val, at, file);
    out[name] = val;
  }
  return out;
}

function parseEntry(name: string, entry: unknown, file: string): McpServerV2 {
  const field = `mcp.${name}`;
  if (!isPlainObject(entry)) throw new ManifestError(file, field, `${field} must be a mapping`);
  for (const key of Object.keys(entry)) {
    if (!ENTRY_KEYS.has(key)) throw new ManifestError(file, `${field}.${key}`, `${field}: unknown field '${key}'`);
  }

  const hasCommand = has(entry, "command");
  const hasUrl = has(entry, "url");
  if (hasCommand && hasUrl) {
    throw new ManifestError(file, field, `${field}: cannot have both 'command' (stdio) and 'url' (http, sse, ws)`);
  }

  let transport: McpServerV2["transport"];
  if (has(entry, "type")) {
    const t = entry.type;
    if (typeof t !== "string" || !(TRANSPORTS as readonly string[]).includes(t)) {
      throw new ManifestError(file, `${field}.type`, `${field}: 'type' must be one of ${TRANSPORTS.join(", ")}`);
    }
    transport = t as McpServerV2["transport"];
    if (transport !== "stdio" && hasCommand) {
      throw new ManifestError(file, field, `${field}: cannot have both 'command' (stdio) and type '${transport}'`);
    }
  } else if (hasCommand) {
    transport = "stdio";
  } else if (hasUrl) {
    throw new ManifestError(file, `${field}.type`, `${field}: 'type' is required with 'url' (http, sse or ws)`);
  } else {
    throw new ManifestError(
      file,
      field,
      `${field}: must have either 'command' (stdio) or 'type' and 'url' (http, sse, ws)`,
    );
  }

  if (transport === "stdio") {
    if (has(entry, "headers")) {
      throw new ManifestError(file, `${field}.headers`, `${field}: 'headers' is only for http, sse and ws servers`);
    }
    if (!hasCommand) {
      throw new ManifestError(file, `${field}.command`, `${field}: 'command' is required for type 'stdio'`);
    }
    const command = nonEmptyString(entry.command, field, "command", file);
    checkRefs(command, `${field}.command`, file);

    let args: string[] = [];
    if (has(entry, "args")) {
      const raw = entry.args;
      if (!Array.isArray(raw) || raw.some((a) => typeof a !== "string")) {
        throw new ManifestError(file, `${field}.args`, `${field}: 'args' must be a list of strings`);
      }
      args = (raw as string[]).map((a, i) => {
        checkRefs(a, `${field}.args[${i}]`, file);
        return a;
      });
    }
    const env: Record<string, string> = has(entry, "env")
      ? stringMap(entry.env, field, "env", ENV_NAME_RE, file)
      : Object.create(null);

    const out: Extract<McpServerV2, { transport: "stdio" }> = { transport, command, args, env };
    if (has(entry, "cwd")) {
      out.cwd = nonEmptyString(entry.cwd, field, "cwd", file);
      checkRefs(out.cwd, `${field}.cwd`, file);
    }
    if (has(entry, "gateway")) {
      if (typeof entry.gateway !== "boolean") {
        throw new ManifestError(file, `${field}.gateway`, `${field}: 'gateway' must be true or false`);
      }
      out.gateway = entry.gateway;
    }
    return out;
  }

  if (has(entry, "gateway")) {
    throw new ManifestError(file, `${field}.gateway`, `${field}: gateway is only for stdio servers`);
  }
  for (const key of STDIO_ONLY) {
    if (has(entry, key)) {
      throw new ManifestError(file, `${field}.${key}`, `${field}: '${key}' is only for stdio servers`);
    }
  }
  if (!hasUrl) {
    throw new ManifestError(file, `${field}.url`, `${field}: 'url' is required for type '${transport}'`);
  }
  const url = nonEmptyString(entry.url, field, "url", file);
  const schemes = transport === "ws" ? /^wss?:\/\//i : /^https?:\/\//i;
  if (!schemes.test(url)) {
    const want = transport === "ws" ? "ws:// or wss://" : "http:// or https://";
    throw new ManifestError(file, `${field}.url`, `${field}: 'url' for type '${transport}' must start with ${want}`);
  }
  checkRefs(url, `${field}.url`, file);
  const headers: Record<string, string> = has(entry, "headers")
    ? stringMap(entry.headers, field, "headers", HEADER_NAME_RE, file)
    : Object.create(null);
  return { transport, url, headers };
}

/**
 * Validates and normalizes the `mcp` map. Server names follow the shared name
 * rules (`checkName`, case-folded duplicates refused). Every map in the result
 * has a null prototype; absent optionals are omitted.
 */
export function parseMcpMap(doc: unknown, file: string): Record<string, McpServerV2> {
  const out: Record<string, McpServerV2> = Object.create(null);
  if (doc === undefined || doc === null) return out;
  if (!isPlainObject(doc)) throw new ManifestError(file, "mcp", "mcp must be a map of server name to server");
  const names = checkNameList(Object.keys(doc), "mcp", file);
  for (const name of names) {
    out[name] = parseEntry(name, doc[name], file);
  }
  return out;
}
