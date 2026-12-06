import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { AmbientItem } from "../../../src/core/adapter.js";
import { claudeInventory } from "../../../src/core/adapters/claude/inventory.js";
import { canonicalJson, digestOf } from "../../../src/core/hash.js";
import { syntheticClaudeHome } from "../helpers.js";

/** A temp project with a `.git` dir and the given files; returns the root. */
function project(files: Record<string, string> = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-proj-")));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".git"));
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return root;
}

/** Sets or deletes ANTHROPIC_API_KEY for this test. */
function apiKey(value: string | undefined): void {
  const had = Object.hasOwn(process.env, "ANTHROPIC_API_KEY");
  const prev = process.env.ANTHROPIC_API_KEY;
  if (value === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = value;
  onTestFinished(() => {
    if (had) process.env.ANTHROPIC_API_KEY = prev;
    else delete process.env.ANTHROPIC_API_KEY;
  });
}

/** chmod 000 locks the owner out only off Windows and when not root. */
const canLockOut = process.platform !== "win32" && process.getuid?.() !== 0;

/** chmod 000 on `p` for this test; the mode is restored before cleanup. */
function lockOut(p: string): void {
  const mode = fs.statSync(p).mode & 0o777;
  fs.chmodSync(p, 0o000);
  onTestFinished(() => fs.chmodSync(p, mode));
}

const names = (items: AmbientItem[], surface: AmbientItem["surface"]) => items.filter((i) => i.surface === surface).map((i) => i.name);
const SKILL = "---\nname: x\ndescription: y\n---\nbody\n";

describe("claudeInventory", () => {
  it("inventories user and project sources by name only", async () => {
    apiKey("sk-test-SECRET-KEY-VALUE");
    const home = syntheticClaudeHome({
      ".claude/skills/beta/SKILL.md": SKILL,
      ".claude/commands/deploy.md": "deploy",
      ".claude/commands/git/sync.md": "sync",
      ".claude/agents/helper.md": "agent",
      ".claude/CLAUDE.md": "my rules",
      ".claude/settings.json": JSON.stringify({
        env: { USER_TOKEN: "env-SECRET-VALUE-1" },
        enabledPlugins: { "tools@market": true, "off@market": false },
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hook-SECRET-VALUE-2" }] }],
        },
      }),
      ".claude.json": "", // replaced below once the project root is known
    });
    const root = project({
      ".claude/skills/gamma/SKILL.md": SKILL,
      ".claude/agents/reviewer.md": "agent",
      ".claude/settings.json": JSON.stringify({
        enabledPlugins: { "proj@market": true },
        hooks: { Stop: [{ hooks: [{ type: "prompt", prompt: "p-SECRET-VALUE-3" }, { type: "command", command: "x" }] }] },
      }),
      ".claude/settings.local.json": JSON.stringify({ enabledPlugins: { "tools@market": false } }),
      ".mcp.json": JSON.stringify({ mcpServers: { projsrv: { command: "srv", env: { K: "mcp-SECRET-VALUE-4" } } } }),
      "CLAUDE.md": "workspace rules",
    });
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { usersrv: { command: "u", env: { T: "mcp-SECRET-VALUE-5" } } },
        projects: { [root]: { mcpServers: { localsrv: { type: "http", url: "https://x.invalid/?k=mcp-SECRET-VALUE-6" } } } },
      }),
    );
    const sub = path.join(root, "src", "deep");
    fs.mkdirSync(sub, { recursive: true });

    const inv = await claudeInventory("interactive", sub, []);
    const items = inv.items;

    expect(inv.hash).toBe(digestOf(items));
    expect(names(items, "skills").sort()).toEqual(["beta", "gamma", "plugin:proj@market"]);
    expect(items.find((i) => i.name === "beta")).toMatchObject({ hideable: true, hideBy: "skillOverrides", builtin: false });
    expect(items.find((i) => i.name === "plugin:proj@market")).toMatchObject({ hideable: true, hideBy: "enabledPlugins:proj@market" });
    expect(names(items, "mcp").sort()).toEqual(["localsrv", "projsrv", "usersrv"]);
    for (const i of items.filter((x) => x.surface === "mcp")) expect(i).toMatchObject({ hideable: true, hideBy: "strictMcp", executable: true });
    expect(names(items, "commands").sort()).toEqual(["deploy", "git:sync"]);
    expect(names(items, "agents").sort()).toEqual(["helper", "reviewer"]);
    expect(names(items, "hooks")).toHaveLength(3);
    for (const i of items.filter((x) => x.surface === "hooks")) expect(i).toMatchObject({ hideable: false, executable: true });
    expect(items.filter((i) => i.surface === "rules")).toEqual([
      { surface: "rules", name: "CLAUDE.md", source: "~/.claude", executable: false, hideable: false, builtin: false },
    ]);
    for (const i of items.filter((x) => ["commands", "agents", "hooks", "rules"].includes(x.surface))) expect(i.hideBy).toBeUndefined();

    const json = canonicalJson(items);
    expect(json).not.toMatch(/SECRET/);
    expect(json).not.toContain(home);
    expect(json).not.toContain(root);
    expect(json).not.toContain(os.tmpdir());
  });

  it("without a .git ancestor the project root is cwd", async () => {
    apiKey("k");
    syntheticClaudeHome({});
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-nogit-")));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "agents", "local.md"), "a");
    const inv = await claudeInventory("headless", dir, []);
    expect(names(inv.items, "agents")).toEqual(["local"]);
  });

  it("an ambient skill with a suit skill's name is listed, not hidden", async () => {
    apiKey("k");
    syntheticClaudeHome({ ".claude/skills/alpha/SKILL.md": SKILL, ".claude/skills/other/SKILL.md": SKILL });
    const inv = await claudeInventory("interactive", project(), ["alpha"]);
    const alpha = inv.items.find((i) => i.name.startsWith("alpha"))!;
    expect(alpha.name).toBe("alpha (also loads from ~/.claude/skills)");
    expect(alpha.hideBy).toBeUndefined();
    expect(alpha.hideable).toBe(false);
    expect(inv.items.find((i) => i.name === "other")).toMatchObject({ hideable: true, hideBy: "skillOverrides" });
  });

  it("a malformed settings file is one named item", async () => {
    apiKey("k");
    syntheticClaudeHome({ ".claude/settings.json": "{" });
    const root = project({ ".mcp.json": "[1,2", ".claude/settings.local.json": "[]" });
    const inv = await claudeInventory("interactive", root, []);
    const malformed = inv.items.filter((i) => i.name.endsWith("(malformed)"));
    expect(malformed.map((i) => [i.name, i.source]).sort()).toEqual([
      [".mcp.json (malformed)", ".mcp.json"],
      ["settings.json (malformed)", "~/.claude/settings.json"],
      ["settings.local.json (malformed)", ".claude/settings.local.json"],
    ]);
    for (const i of malformed) expect(i.hideBy).toBeUndefined();
  });

  it.skipIf(!canLockOut)("an unreadable settings file or directory is one named item", async () => {
    apiKey("k");
    const home = syntheticClaudeHome({
      ".claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } }),
      ".claude.json": "{}",
      ".claude/skills/beta/SKILL.md": SKILL,
      ".claude/commands/deploy.md": "deploy",
      ".claude/commands/git/sync.md": "sync",
      ".claude/agents/helper.md": "agent",
    });
    const root = project({ ".mcp.json": "{}" });
    lockOut(path.join(home, ".claude", "settings.json"));
    lockOut(path.join(home, ".claude.json"));
    lockOut(path.join(root, ".mcp.json"));
    lockOut(path.join(home, ".claude", "skills"));
    lockOut(path.join(home, ".claude", "commands", "git"));
    lockOut(path.join(home, ".claude", "agents"));
    const inv = await claudeInventory("interactive", root, []);
    expect(inv.items.map((i) => [i.surface, i.name, i.source, i.hideBy])).toEqual([
      ["skills", "skills (unreadable)", "~/.claude/skills", undefined],
      ["mcp", ".claude.json (unreadable)", "~/.claude.json", undefined],
      ["mcp", ".mcp.json (unreadable)", ".mcp.json", undefined],
      ["commands", "deploy", "~/.claude/commands", undefined],
      ["commands", "git (unreadable)", "~/.claude/commands", undefined],
      ["agents", "agents (unreadable)", "~/.claude/agents", undefined],
      ["hooks", "settings.json (unreadable)", "~/.claude/settings.json", undefined],
    ]);
  });

  it.skipIf(process.platform === "win32")("a command directory symlinked into itself is read once, without looping", async () => {
    apiKey("k");
    const home = syntheticClaudeHome({ ".claude/commands/git/sync.md": "sync" });
    fs.symlinkSync("..", path.join(home, ".claude", "commands", "git", "up"));
    fs.symlinkSync(path.join(home, ".claude", "commands"), path.join(home, ".claude", "commands", "self"));
    const inv = await claudeInventory("interactive", project(), []);
    expect(names(inv.items, "commands")).toEqual(["git:sync"]);
  });

  it("connectors are listed without an API key and absent with one", async () => {
    syntheticClaudeHome({});
    const root = project();
    apiKey(undefined);
    const without = await claudeInventory("interactive", root, []);
    expect(without.items).toEqual([
      { surface: "mcp", name: "claude.ai connectors (not measured)", source: "claude.ai", executable: true, hideable: false, builtin: false },
    ]);
    process.env.ANTHROPIC_API_KEY = "k";
    const withKey = await claudeInventory("interactive", root, []);
    expect(withKey.items).toEqual([]);
  });

  it("an empty home and project inventory nothing but stays deterministic", async () => {
    apiKey("k");
    syntheticClaudeHome({});
    const root = project();
    const a = await claudeInventory("interactive", root, []);
    const b = await claudeInventory("resume", root, []);
    expect(a).toEqual({ items: [], hash: digestOf([]) });
    expect(b).toEqual(a);
  });
});
