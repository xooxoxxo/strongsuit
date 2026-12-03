/**
 * Context-cost estimate (plan Task 23): roughly how many tokens a compiled
 * suit puts into the context at session start. It replaces the legacy
 * `bytes / 4` of a whole library entry (audit #4): skills, agents and
 * commands cost their listing (name and description), never their bodies.
 *
 * Only delivered, active items count: anything in `input.skipped` or
 * `input.suit.inactive` is left out. Everything is read from the reviewed
 * snapshot trees in `input.suit.trees`, never from the live library.
 *
 * It is always an estimate, and says so; `partial` marks one that leaves out
 * something the harness does load (unmeasured MCP schemas, an agent or
 * command with no description file).
 */

import fs from "node:fs";
import path from "node:path";
import { readFrontmatter } from "../frontmatter.js";
import type { LoadProfile } from "./adapter.js";
import type { CompileInput } from "./build.js";
import { walkTree } from "./tree.js";

/** Reviewed or measured tool-schema sizes per MCP server (milestone 2 `measure`). */
export interface SchemaInventory {
  [server: string]: { tool: string; tokens: number }[];
}

export interface CostEstimate {
  /** The sum of the numeric breakdown values. */
  tokens: number;
  partial: boolean;
  breakdown: { skills: number; rules: number; agents: number; commands: number; mcp: number | null };
  notCounted: string[];
  label: string;
}

const NOT_MEASURED = "MCP tool schemas (not measured)";
const LAZY = "MCP tool schemas (loaded lazily)";

// Listings (name + description) are measured in string length (UTF-16 code
// units); rule files, which load whole, in bytes. Both divided by 4.
const listing = (name: string, desc: string): number => Math.ceil((name.length + desc.length) / 4);

/** The listed name (frontmatter `name` when a non-empty string, else the component name) and description. */
function listed(file: string, component: string): { name: string; desc: string } {
  const fm = readFrontmatter(file);
  return {
    name: typeof fm.name === "string" && fm.name !== "" ? fm.name : component,
    desc: typeof fm.description === "string" ? fm.description : "",
  };
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The file holding a component's frontmatter. A skill: `SKILL.md`. An agent
 * or command: the single-file root itself, else `<dir>/<name>.md`, else
 * `<dir>/AGENT.md` or `COMMAND.md`.
 */
function describedBy(root: string, name: string, kind: "skills" | "agents" | "commands"): string | undefined {
  const candidates = kind === "skills" ? ["SKILL.md"] : [`${name}.md`, kind === "agents" ? "AGENT.md" : "COMMAND.md"];
  if (kind !== "skills" && isFile(root)) return root;
  return candidates.map((c) => path.join(root, c)).find(isFile);
}

/** Bytes of every `.md` file in a rule tree (a single `<name>.md` file or a directory). */
function ruleBytes(root: string, name: string): number {
  const entries = walkTree(root, { logicalName: `${name}.md` });
  return entries.filter((e) => e.type === "file" && e.path.endsWith(".md")).reduce((sum, e) => sum + (e.size ?? 0), 0);
}

export function estimateCost(input: CompileInput, profile: LoadProfile, schemas?: SchemaInventory): CostEstimate {
  const off = new Set([...input.skipped, ...input.suit.inactive].map((s) => s.key.toLowerCase()));
  const delivered = (key: string): boolean => !off.has(key.toLowerCase());
  const notCounted: string[] = [];
  let partial = false;

  let skills = 0;
  let rules = 0;
  let agents = 0;
  let commands = 0;
  for (const key of Object.keys(input.suit.trees)) {
    if (!delivered(key)) continue;
    const t = input.suit.trees[key];
    if (t.kind === "rules") {
      if (profile.rules === "full") rules += Math.ceil(ruleBytes(t.root, t.name) / 4);
      continue;
    }
    if ((t.kind === "agents" && profile.agents === "none") || (t.kind === "commands" && profile.commands === "none")) continue;
    const file = describedBy(t.root, t.name, t.kind);
    if (file === undefined) {
      notCounted.push(`${key} (no description file)`);
      partial = true;
      continue;
    }
    const { name, desc } = listed(file, t.name);
    if (t.kind === "skills") {
      skills += listing(name, desc.slice(0, profile.skillDescCap));
    } else {
      const n = listing(name, desc);
      if (t.kind === "agents") agents += n;
      else commands += n;
    }
  }
  if (profile.skillListingBudget !== undefined) skills = Math.min(skills, profile.skillListingBudget);
  if (profile.rulesBudget !== undefined) rules = Math.min(rules, profile.rulesBudget);

  // MCP, per server: known schemas cost every tool upfront, or only the
  // eager tools when lazy. An unmeasured server is named in notCounted (and
  // makes an upfront estimate partial); when no server is measured, `mcp` is
  // null upfront (0 lazily) with one generic entry.
  // An eagerTools entry is "server:tool" (that server only) or "tool" (any server).
  const upfront = profile.mcpSchemas === "upfront";
  const eager = (server: string, tool: string): boolean => profile.eagerTools.includes(tool) || profile.eagerTools.includes(`${server}:${tool}`);
  let measuredSum = 0;
  let measured = 0;
  const unmeasured: string[] = [];
  for (const server of Object.keys(input.suit.resolved.manifest.mcp)) {
    if (!delivered(`mcp:${server}`)) continue;
    const tools = schemas !== undefined && Object.hasOwn(schemas, server) ? schemas[server] : undefined;
    if (tools === undefined) {
      unmeasured.push(server);
      continue;
    }
    measured++;
    measuredSum += tools.filter((t) => upfront || eager(server, t.tool)).reduce((sum, t) => sum + t.tokens, 0);
  }
  let mcp: number | null = measuredSum;
  if (unmeasured.length > 0) {
    if (upfront) partial = true;
    if (measured === 0) {
      if (upfront) mcp = null;
      notCounted.push(upfront ? NOT_MEASURED : LAZY);
    } else {
      for (const server of unmeasured) notCounted.push(`mcp:${server} tool schemas (${upfront ? "not measured" : "loaded lazily"})`);
    }
  }

  const tokens = skills + rules + agents + commands + (mcp ?? 0);
  const kinds = ["skills"];
  if (profile.rules === "full") kinds.push("rules");
  if (profile.agents === "description") kinds.push("agents");
  if (profile.commands === "description") kinds.push("commands");
  if (mcp !== null) kinds.push("MCP");
  const tail = notCounted.length > 0 ? `; not counted: ${notCounted.join(", ")}` : "";
  const label = `${formatTokens(tokens)}${partial ? " partial" : ""} · estimate: ${kinds.join(", ")}${tail}`;
  return { tokens, partial, breakdown: { skills, rules, agents, commands, mcp }, notCounted, label };
}

/** Negatives clamp to 0; 950 → "~950 tok"; 1050 → "~1.1k tok"; 1800 → "~1.8k tok"; 12000 → "~12k tok". */
export function formatTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n < 1000) return `~${n} tok`;
  const tenths = Math.round(n / 100);
  if (tenths < 100) return `~${tenths % 10 === 0 ? tenths / 10 : (tenths / 10).toFixed(1)}k tok`;
  return `~${Math.round(n / 1000)}k tok`;
}
