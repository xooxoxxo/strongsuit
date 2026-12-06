/**
 * The suit's Claude settings file (`--settings`): what it hides from the
 * owner's own config, its hooks, and its permissions (D4, for the agent and
 * its subagents). Built from `CompileInput` only.
 *
 * Keys, in this order and only when non-empty:
 * - `skillOverrides`: `"off"` per ambient skill hidden by `skillOverrides`;
 * - `enabledPlugins`: `false` per ambient plugin hidden by `enabledPlugins`,
 *   then `true` per `x-claude.plugins` entry;
 * - `hooks`: portable hooks under `CLAUDE_EVENTS`, then the `x-claude`
 *   native hooks, each `command` taken from `launch`;
 * - `permissions`: `allow`, `ask`, `deny`.
 *
 * `inherit: ambient` hides nothing.
 */

import { hideableNow } from "../../adapter.js";
import type { CompileInput } from "../../build.js";
import { nativeHookElements, nativeItem } from "../../native-hooks.js";
import { escapeText } from "../../review/plan.js";
import { CLAUDE_EVENTS } from "./events.js";

/** Every key `settings.json` may hold, in the order it holds them. */
export const CLAUDE_SETTINGS_KEYS: readonly string[] = ["skillOverrides", "enabledPlugins", "hooks", "permissions"];
/** The lists of a Claude `permissions` block, in the order they are written. */
export const CLAUDE_PERMISSION_LISTS = ["allow", "ask", "deny"] as const;
export type ClaudePermissionList = (typeof CLAUDE_PERMISSION_LISTS)[number];
/** The hook types a Claude settings group may hold. */
export const CLAUDE_HOOK_TYPES: readonly string[] = ["command", "prompt", "agent"];

type Json = Record<string, unknown>;

function isPlainObject(v: unknown): v is Json {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** The keys compile leaves out: skipped at assessment or inactive (as `launch` does). */
export function offKeys(input: CompileInput): Set<string> {
  return new Set([...input.skipped.map((s) => s.key), ...input.suit.inactive.map((i) => i.key)]);
}

/**
 * The `x-claude.permissions` lists, and why any of it can't be delivered: a
 * key other than `allow`, `ask` or `deny` ("isn't supported"), or a list that
 * isn't one of strings. A problem is a non-waivable loss at assessment.
 */
export function xClaudePermissions(block: Json | undefined): { lists: Record<ClaudePermissionList, string[]>; problems: string[] } {
  const lists: Record<ClaudePermissionList, string[]> = { allow: [], ask: [], deny: [] };
  const problems: string[] = [];
  if (block === undefined || !Object.hasOwn(block, "permissions") || block.permissions === null) return { lists, problems };
  const p = block.permissions;
  if (!isPlainObject(p)) return { lists, problems: ["x-claude.permissions must be a mapping"] };
  for (const k of Object.keys(p)) {
    const at = `x-claude.permissions.${escapeText(k)}`;
    if (!(CLAUDE_PERMISSION_LISTS as readonly string[]).includes(k)) {
      problems.push(`${at} isn't supported`);
      continue;
    }
    const v = p[k];
    if (!Array.isArray(v) || !v.every((r) => typeof r === "string")) {
      problems.push(`${at} must be a list of strings`);
      continue;
    }
    lists[k as ClaudePermissionList] = [...(v as string[])];
  }
  return { lists, problems };
}

/** A plugin id from an `x-claude.plugins` entry: `"name@marketplace"` or `{ ref }`. */
function pluginId(entry: unknown): string | undefined {
  if (typeof entry === "string" && entry !== "") return entry;
  if (isPlainObject(entry) && typeof entry.ref === "string" && entry.ref !== "") return entry.ref;
  return undefined;
}

/** The settings-shaped group for one hook (copied from legacy `hooks.ts` `toSettingsGroup`). */
function toSettingsGroup(hook: { matcher?: string; command: string; timeout?: number }): Json {
  return {
    ...(hook.matcher !== undefined ? { matcher: hook.matcher } : {}),
    hooks: [
      {
        type: "command",
        command: hook.command,
        ...(hook.timeout !== undefined ? { timeout: hook.timeout } : {}),
      },
    ],
  };
}

function hooksOf(input: CompileInput, off: Set<string>): Record<string, Json[]> {
  const m = input.suit.resolved.manifest;
  const hooks: Record<string, Json[]> = Object.create(null);
  const add = (event: string, group: Json): void => {
    (Object.hasOwn(hooks, event) ? hooks[event] : (hooks[event] = [])).push(group);
  };

  m.hooks.forEach((h, i) => {
    const key = `hook:${input.suit.resolved.hookOrigins[i].id}`;
    if (off.has(key)) return;
    // A hook may be a restriction: one that should run but can't is never dropped silently.
    if (!Object.hasOwn(input.launch, key)) throw new Error(`claude compile: ${key} has no launch entry`);
    add(CLAUDE_EVENTS[h.event], toSettingsGroup({ matcher: h.matcher, command: input.launch[key].command, timeout: h.timeout }));
  });

  // Native hooks: each group as reviewed, with every `command` from its launch entry.
  const block = m.x.claude;
  const elements = nativeHookElements(block?.hooks);
  const ids = input.suit.resolved.xHookIds.claude ?? [];
  if (ids.length !== elements.length) throw new Error(`x-claude.hooks: ${ids.length} ids for ${elements.length} native hooks`);
  elements.forEach(({ event, el }, n) => {
    const item = nativeItem("claude", ids[n]);
    // buildSuit refuses an element that isn't an event's hook group.
    if (off.has(item) || event === undefined || !isPlainObject(el) || !Array.isArray(el.hooks)) return;
    const list: Json[] = [];
    el.hooks.forEach((h: unknown, k: number) => {
      if (!isPlainObject(h)) return;
      if (h.type !== "command") {
        list.push({ ...h });
        return;
      }
      const owner = `${item}:${k}`;
      if (off.has(owner)) return;
      if (!Object.hasOwn(input.launch, owner)) throw new Error(`claude compile: ${owner} has no launch entry`);
      list.push({ ...h, command: input.launch[owner].command });
    });
    if (list.length > 0) add(event, { ...el, hooks: list });
  });
  return hooks;
}

function permissionsOf(input: CompileInput): Partial<Record<ClaudePermissionList, string[]>> {
  const m = input.suit.resolved.manifest;
  const p = m.permissions;
  const lists: Record<ClaudePermissionList, string[]> = { allow: [], ask: [], deny: [] };
  if (p.shell !== undefined) lists[p.shell === "deny" ? "deny" : p.shell === "prompt" ? "ask" : "allow"].push("Bash");
  if (p.filesystem === "read-only") lists.deny.push("Edit", "Write", "NotebookEdit");
  lists.deny.push(...(p.tool_deny ?? []));

  const x = xClaudePermissions(m.x.claude);
  // Assessment blocks these; compile refuses rather than drop a restriction.
  if (x.problems.length > 0) throw new Error(`claude compile: ${x.problems.join("; ")}`);
  for (const l of CLAUDE_PERMISSION_LISTS) lists[l].push(...x.lists[l]);

  // D3: the agent never edits the strongsuit home. The path starts with `/`, so the rule starts with `//`.
  // R52: nor reads the sessions dir, where the per-invocation secret files are.
  if (input.guardHome !== "") lists.deny.push(`Edit(/${input.guardHome}/**)`, `Write(/${input.guardHome}/**)`, `Read(/${input.guardHome}/sessions/**)`);

  const out: Partial<Record<ClaudePermissionList, string[]>> = {};
  for (const l of CLAUDE_PERMISSION_LISTS) if (lists[l].length > 0) out[l] = [...new Set(lists[l])];
  return out;
}

/**
 * The suit's `settings.json` (see the module comment). `_finalDir` is where
 * the artifact will live; `input.launch` is already bound to it.
 */
export function claudeSettings(input: CompileInput, _finalDir: string): Record<string, unknown> {
  const m = input.suit.resolved.manifest;
  const off = offKeys(input);
  const inherit = m.inherit === "ambient";
  const settings: Json = {};

  // Null prototypes: ambient names and plugin ids are owner text (`__proto__` included).
  const skillOverrides: Record<string, string> = Object.create(null);
  const enabledPlugins: Record<string, boolean> = Object.create(null);
  if (!inherit) {
    for (const it of input.ambient.items) {
      if (it.builtin || it.hideBy === undefined || !hideableNow(it, input.caps)) continue;
      if (it.hideBy === "skillOverrides") skillOverrides[it.name] = "off";
      else if (it.hideBy.startsWith("enabledPlugins:")) enabledPlugins[it.hideBy.slice("enabledPlugins:".length)] = false;
    }
  }
  const plugins = m.x.claude?.plugins;
  if (Array.isArray(plugins)) {
    for (const entry of plugins) {
      const id = pluginId(entry);
      if (id !== undefined) enabledPlugins[id] = true;
    }
  }
  if (Object.keys(skillOverrides).length > 0) settings.skillOverrides = skillOverrides;
  if (Object.keys(enabledPlugins).length > 0) settings.enabledPlugins = enabledPlugins;

  const hooks = hooksOf(input, off);
  if (Object.keys(hooks).length > 0) settings.hooks = hooks;

  const permissions = permissionsOf(input);
  if (Object.keys(permissions).length > 0) settings.permissions = permissions;
  return settings;
}
