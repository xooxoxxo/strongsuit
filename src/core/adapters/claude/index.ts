/**
 * The Claude Code adapter: probe, inventory, assessment, compile, validate,
 * and the launch contract (arguments and invocation, `args.ts`).
 */

import path from "node:path";
import { assessFromCaps, type Adapter, type Assessment, type LoadProfile } from "../../adapter.js";
import { userHome } from "../../home.js";
import { escapeText } from "../../review/plan.js";
import { claudeInvocation, parseClaudeArgs } from "./args.js";
import { compileClaude, validateClaude } from "./compile.js";
import { claudeInventory } from "./inventory.js";
import { probeClaude } from "./probe.js";
import { xClaudePermissions } from "./settings.js";

const LOAD_PROFILE: LoadProfile = { skillDescCap: 1024, mcpSchemas: "upfront", eagerTools: [], rules: "full", agents: "description", commands: "description" };

/**
 * `assessFromCaps`, plus a loss that can't be waived per `x-claude.permissions`
 * key compile can't deliver, a waivable loss for `filesystem: read-only`
 * while shell isn't `deny` (the shell can still write; ruling R8), a
 * waivable loss per launching stdio server with a `cwd` (Claude starts every
 * stdio server in the session directory; ruling R50, measured on 2.1.337),
 * and each `ws` server skipped: Claude has no ws transport.
 */
export function assessClaude(input: Parameters<Adapter["assess"]>[0]): Assessment {
  const a = assessFromCaps(input.suit, input.caps, input.ambient, "claude");
  const m = input.suit.resolved.manifest;
  for (const message of xClaudePermissions(m.x.claude).problems) a.losses.push({ code: "permission-unenforced", message, waivable: false });
  const p = m.permissions;
  if (p.filesystem === "read-only" && p.shell !== "deny") {
    a.losses.push({ code: "permission-unenforced", message: `filesystem=read-only can't be enforced on claude while shell is ${p.shell ?? "unset"}`, waivable: true });
  }
  const v = input.version === undefined ? "" : ` ${escapeText(input.version)}`;
  for (const name of Object.keys(m.mcp)) {
    const key = `mcp:${name}`;
    const s = m.mcp[name];
    if (s.transport === "ws" && !a.skipped.some((x) => x.key === key)) a.skipped.push({ key, reason: "ws transport isn't supported on claude" });
    if (s.transport === "stdio" && s.cwd !== undefined && !a.skipped.some((x) => x.key === key)) {
      a.losses.push({
        code: "other",
        message: `claude${v} starts MCP server '${escapeText(name)}' in the session directory, not ${escapeText(homeShown(s.cwd))}`,
        waivable: true,
      });
    }
  }
  return a;
}

/** `p` as `~/…` when it is under the user's home; else unchanged. */
function homeShown(p: string): string {
  if (p === "~" || p.startsWith("~/")) return p;
  const home = userHome();
  const rel = path.relative(home, p);
  if (rel === "") return "~";
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : p;
}

export function claudeAdapter(): Adapter {
  return {
    harness: "claude",
    adapterVersion: "0.1.0",
    tiers: { fast: "haiku", balanced: "sonnet", reasoning: "opus" },
    ownsModel: (model) => /^(claude-|haiku$|sonnet$|opus$)/.test(model),
    probe: probeClaude,
    inventory: claudeInventory,
    assess: assessClaude,
    compile: compileClaude,
    validate: validateClaude,
    loadProfile: () => ({ ...LOAD_PROFILE, eagerTools: [] }),
    parseArgs: parseClaudeArgs,
    invocation: claudeInvocation,
  };
}
