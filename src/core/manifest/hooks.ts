/** Portable hooks of a v2 manifest, and the per-occurrence ids their approvals key on. */

import { digestOf } from "../hash.js";
import { ManifestError } from "./types.js";

export const PORTABLE_HOOK_EVENTS = [
  "session_start",
  "prompt_submit",
  "pre_tool_use",
  "post_tool_use",
  "stop",
  "session_end",
] as const;
export type PortableHookEvent = (typeof PORTABLE_HOOK_EVENTS)[number];

/** `optional` is always set (false = required); absent `matcher`/`timeout` are omitted. */
export interface HookV2 {
  event: PortableHookEvent;
  matcher?: string;
  command: string;
  /** Seconds. */
  timeout?: number;
  optional: boolean;
}

const HOOK_KEYS = new Set(["event", "matcher", "command", "timeout", "required", "optional"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseHook(entry: unknown, i: number, file: string): HookV2 {
  const field = `hooks[${i}]`;
  if (!isPlainObject(entry)) throw new ManifestError(file, field, `${field} must be a mapping`);
  for (const key of Object.keys(entry)) {
    if (!HOOK_KEYS.has(key)) throw new ManifestError(file, `${field}.${key}`, `${field}: unknown field '${key}'`);
  }

  const event = entry.event;
  if (typeof event !== "string" || !(PORTABLE_HOOK_EVENTS as readonly string[]).includes(event)) {
    const shown = typeof event === "string" ? `'${event}'` : "missing or not a string";
    throw new ManifestError(
      file,
      `${field}.event`,
      `${field}: event ${shown} is not portable (one of ${PORTABLE_HOOK_EVENTS.join(", ")}); ` +
        "put harness-native events under x-<harness>.hooks",
    );
  }

  const command = entry.command;
  if (typeof command !== "string" || command.trim() === "") {
    throw new ManifestError(file, `${field}.command`, `${field}: 'command' must be a non-empty string`);
  }

  for (const flag of ["required", "optional"] as const) {
    if (has(entry, flag) && typeof entry[flag] !== "boolean") {
      throw new ManifestError(file, `${field}.${flag}`, `${field}: '${flag}' must be true or false`);
    }
  }
  if (has(entry, "required") && has(entry, "optional") && entry.required === entry.optional) {
    throw new ManifestError(
      file,
      field,
      `${field}: 'required: ${String(entry.required)}' and 'optional: ${String(entry.optional)}' contradict; set one`,
    );
  }
  let optional = false;
  if (has(entry, "optional")) optional = entry.optional as boolean;
  else if (has(entry, "required")) optional = !entry.required;

  const out: HookV2 = { event: event as PortableHookEvent, command, optional };
  if (has(entry, "matcher")) {
    if (typeof entry.matcher !== "string" || entry.matcher.trim() === "") {
      throw new ManifestError(file, `${field}.matcher`, `${field}: 'matcher' must be a non-empty string`);
    }
    out.matcher = entry.matcher;
  }
  if (has(entry, "timeout")) {
    const t = entry.timeout;
    if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) {
      throw new ManifestError(file, `${field}.timeout`, `${field}: 'timeout' must be a positive number of seconds`);
    }
    out.timeout = t;
  }
  return out;
}

/** Validates and normalizes the `hooks` list; `null`/absent means no hooks. */
export function parseHooks(doc: unknown, file: string): HookV2[] {
  if (doc === undefined || doc === null) return [];
  if (!Array.isArray(doc)) throw new ManifestError(file, "hooks", "hooks must be a list");
  return doc.map((entry, i) => parseHook(entry, i, file));
}

/** Plain copy with only the known fields, skipping undefined, so digestOf never throws. */
function plainHook(hook: HookV2): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {
    event: hook.event,
    command: hook.command,
    optional: hook.optional,
  };
  if (hook.matcher !== undefined) out.matcher = hook.matcher;
  if (hook.timeout !== undefined) out.timeout = hook.timeout;
  return out;
}

/**
 * One stable id per hook occurrence: `digestOf({layer, hook, n}).slice(0, 16)`,
 * where `n` counts the identical hooks before it in the same layer.
 */
export function hookOccurrenceIds(layer: string, hooks: HookV2[]): string[] {
  const seen = new Map<string, number>();
  return hooks.map((h) => {
    const hook = plainHook(h);
    const key = digestOf(hook);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return digestOf({ layer, hook, n }).slice(0, 16);
  });
}

/** One line for review and status output; the command is shown in full, never truncated. */
export function formatHookV2(hook: HookV2): string {
  let head: string = hook.event;
  if (hook.matcher !== undefined) head += ` [${hook.matcher}]`;
  if (hook.timeout !== undefined) head += ` timeout ${hook.timeout}s`;
  head += hook.optional ? " optional" : " required";
  return `${head}: ${hook.command}`;
}
