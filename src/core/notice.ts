/**
 * The suit notice (plan Task 6): the text an adapter appends to the harness's
 * rules so the agent knows which suit it is wearing. It names items only,
 * never a path, and is deterministic: lists are sorted, an empty one is
 * `none`, and skipped and inactive items (by exact key, as `launch`) are
 * left out. The text ends with a newline; callers add none.
 *
 * Names are written as they are: manifest parsing (`checkName`,
 * manifest/types.ts) limits suit, layer, component and MCP server names to
 * `[A-Za-z0-9._-]`, so none can hold a newline, a quote or `-->`.
 */

import type { CompileInput } from "./build.js";

const list = (names: string[]): string => (names.length === 0 ? "none" : [...names].sort().join(", "));

export function noticeText(input: CompileInput): string {
  const { suit } = input;
  const m = suit.resolved.manifest;
  const off = new Set([...input.skipped.map((s) => s.key), ...suit.inactive.map((i) => i.key)]);
  const on = (key: string): boolean => !off.has(key);
  const names = (kind: "skills" | "agents" | "commands" | "rules"): string[] => m[kind].filter((n) => on(`${kind}:${n}`));
  const mcp = Object.keys(m.mcp).filter((n) => on(`mcp:${n}`));
  const hooks = suit.resolved.hookOrigins.filter((h) => on(`hook:${h.id}`)).length;
  return [
    "<!-- strongsuit notice -->",
    `You are wearing the suit "${suit.resolved.id}" (revision ${suit.hash.slice(0, 8)}) in ${input.harness}.`,
    `Skills: ${list(names("skills"))}. MCP servers: ${list(mcp)}. Agents: ${list(names("agents"))}. Commands: ${list(names("commands"))}. Rules: ${list(names("rules"))}. Hooks: ${hooks}.`,
    "To check the current suit, run `suit status --json`.",
    "",
  ].join("\n");
}
