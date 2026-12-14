import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { AmbientItem } from "../../../src/core/adapter.js";
import { codexInventory } from "../../../src/core/adapters/codex/inventory.js";
import { TomlSyntaxError } from "../../../src/core/toml.js";
import { syntheticClaudeHome } from "../helpers.js";

const SKILL = "---\nname: x\ndescription: y\n---\nbody\n";

/** A temp repo with a `.git` dir and the given files; returns its real path. */
function repo(files: Record<string, string> = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-codex-repo-")));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".git"));
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return root;
}

/** Points CODEX_HOME at `dir` (or clears it) for this test. */
function codexHomeEnv(dir: string | undefined): void {
  const had = Object.hasOwn(process.env, "CODEX_HOME");
  const prev = process.env.CODEX_HOME;
  if (dir === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = dir;
  onTestFinished(() => {
    if (had) process.env.CODEX_HOME = prev;
    else delete process.env.CODEX_HOME;
  });
}

/** A `[projects."<root>"]` trust table, the path escaped for a TOML basic string. */
function trust(root: string, level: string): string {
  return `[projects."${root.replace(/\\/g, "\\\\")}"]\ntrust_level = "${level}"\n`;
}

const on = (items: AmbientItem[], surface: AmbientItem["surface"]) => items.filter((i) => i.surface === surface);
const names = (items: AmbientItem[], surface: AmbientItem["surface"]) => on(items, surface).map((i) => i.name);

describe("codexInventory", () => {
  it("lists user, agents and repo skills; the bundled .system ones are builtin", async () => {
    codexHomeEnv(undefined);
    const home = syntheticClaudeHome({
      ".codex/skills/mine/SKILL.md": SKILL,
      ".codex/skills/.system/openai-docs/SKILL.md": SKILL,
      ".codex/skills/.system/skill-creator/SKILL.md": SKILL,
      ".agents/skills/shared/SKILL.md": SKILL,
    });
    const r = repo({ ".agents/skills/local/SKILL.md": SKILL });
    const inv = await codexInventory("interactive", r, []);
    expect(names(inv.items, "skills").sort()).toEqual(["local", "mine", "openai-docs", "shared", "skill-creator"]);
    const mine = inv.items.find((i) => i.name === "mine")!;
    expect(mine).toMatchObject({ builtin: false, hideable: true, executable: false });
    expect(mine.hideBy).toBe(`skillsConfig:${path.join(home, ".codex", "skills", "mine", "SKILL.md")}`);
    const docs = inv.items.find((i) => i.name === "openai-docs")!;
    expect(docs).toMatchObject({ builtin: true, hideable: true, hideBy: "bundledSkills" });
    const local = inv.items.find((i) => i.name === "local")!;
    expect(local.hideBy).toBe(`skillsConfig:${path.join(r, ".agents", "skills", "local", "SKILL.md")}`);
    expect(local.source).toBe(".agents/skills");
    expect(inv.items.find((i) => i.name === "shared")!.source).toBe("~/.agents/skills");
  });

  it("honours CODEX_HOME", async () => {
    syntheticClaudeHome({});
    const alt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-codex-alt-")));
    onTestFinished(() => fs.rmSync(alt, { recursive: true, force: true }));
    fs.mkdirSync(path.join(alt, "skills", "altskill"), { recursive: true });
    fs.writeFileSync(path.join(alt, "skills", "altskill", "SKILL.md"), SKILL);
    fs.writeFileSync(path.join(alt, "AGENTS.md"), "rules");
    codexHomeEnv(alt);
    const inv = await codexInventory("interactive", repo(), []);
    expect(names(inv.items, "skills")).toEqual(["altskill"]);
  });

  it("lists MCP servers from the user config, hideable by mcpEnabled, names only", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({
      ".codex/config.toml": [
        "[mcp_servers.node_repl]",
        'command = "node"',
        'args = ["--secret-arg"]',
        "[mcp_servers.node_repl.env]",
        'TOKEN = "SECRET-VALUE"',
        "[mcp_servers.web]",
        'url = "https://example.test/secret"',
      ].join("\n"),
    });
    const inv = await codexInventory("interactive", repo(), []);
    expect(on(inv.items, "mcp").map((i) => [i.name, i.hideBy, i.executable, i.hideable])).toEqual([
      ["node_repl", "mcpEnabled:node_repl", true, true],
      ["web", "mcpEnabled:web", true, true],
    ]);
    expect(on(inv.items, "mcp")[0]!.source).toBe("~/.codex/config.toml");
    expect(JSON.stringify(inv)).not.toMatch(/SECRET|secret/);
  });

  it("counts a project's .codex/config.toml only when the project is trusted", async () => {
    codexHomeEnv(undefined);
    const r = repo({ ".codex/config.toml": '[mcp_servers.projonly]\ncommand = "x"\n', "AGENTS.md": "repo rules" });
    syntheticClaudeHome({ ".codex/config.toml": trust(r, "trusted") });
    const inv = await codexInventory("interactive", r, []);
    expect(on(inv.items, "mcp").map((i) => [i.name, i.source])).toEqual([["projonly", ".codex/config.toml"]]);
    expect(on(inv.items, "mcp")[0]!.hideBy).toBe("mcpEnabled:projonly");
  });

  it("ignores project config for an untrusted or unlisted project, but still lists its skills and AGENTS.md", async () => {
    codexHomeEnv(undefined);
    const r = repo({
      ".codex/config.toml": '[mcp_servers.projonly]\ncommand = "x"\n',
      "AGENTS.md": "repo rules",
      ".agents/skills/local/SKILL.md": SKILL,
    });
    syntheticClaudeHome({ ".codex/config.toml": trust(r, "untrusted") });
    const inv = await codexInventory("interactive", r, []);
    expect(names(inv.items, "mcp")).toEqual([]);
    expect(names(inv.items, "skills")).toEqual(["local"]);
    expect(names(inv.items, "rules")).toEqual(["AGENTS.md"]);
    // No [projects] entry at all: same.
    syntheticClaudeHome({ ".codex/config.toml": "" });
    expect(names((await codexInventory("interactive", r, [])).items, "mcp")).toEqual([]);
  });

  it("trusts a subdirectory when the repo root is trusted, and merges configs root to cwd", async () => {
    codexHomeEnv(undefined);
    const r = repo({
      ".codex/config.toml": '[mcp_servers.rootsrv]\ncommand = "x"\n',
      "pkg/.codex/config.toml": '[mcp_servers.pkgsrv]\ncommand = "x"\n',
    });
    syntheticClaudeHome({ ".codex/config.toml": trust(r, "trusted") });
    const inv = await codexInventory("interactive", path.join(r, "pkg"), []);
    expect(names(inv.items, "mcp")).toEqual(["rootsrv", "pkgsrv"]);
    expect(on(inv.items, "mcp")[1]!.source).toBe("pkg/.codex/config.toml");
  });

  it("lists plugins and the MCP servers they bundle", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({
      ".codex/config.toml": [
        '[plugins."tools@market"]',
        "enabled = true",
        '[plugins."tools@market".mcp_servers.helper]',
        "enabled = true",
        '[plugins."tools@market".mcp_servers.off]',
        "enabled = false",
        '[plugins."gone@market"]',
        "enabled = false",
      ].join("\n"),
    });
    const inv = await codexInventory("interactive", repo(), []);
    const plugin = inv.items.find((i) => i.name === "plugin:tools@market")!;
    expect(plugin).toMatchObject({ surface: "skills", executable: true, hideable: true, hideBy: "pluginEnabled:tools@market" });
    const srv = inv.items.find((i) => i.name === "tools@market/helper")!;
    expect(srv).toMatchObject({ surface: "mcp", executable: true, hideable: true, hideBy: "pluginEnabled:tools@market:helper" });
    expect(inv.items.some((i) => i.name.includes("gone@market") || i.name.endsWith("/off"))).toBe(false);
  });

  it("lists the repo's AGENTS.md and the owner's exec-policy rules, and not the Codex home's AGENTS.md or hooks (R37, H4)", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({
      ".codex/AGENTS.md": "mine",
      ".codex/rules/default.rules": "prefix_rule()",
      ".codex/rules/team.rules": "prefix_rule()",
      ".codex/rules/notes.txt": "not a rule file",
      ".codex/config.toml": "[features]\nhooks = true\n[[hooks.Stop]]\ntype = \"command\"\n",
      ".codex/hooks.json": JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "x" }] }] } }),
    });
    const inv = await codexInventory("interactive", repo({ "AGENTS.md": "repo" }), []);
    expect(on(inv.items, "rules").map((i) => [i.name, i.hideable])).toEqual([
      ["rules/default.rules", false],
      ["rules/team.rules", false],
      ["AGENTS.md", false],
    ]);
    expect(on(inv.items, "hooks")).toEqual([]);
  });

  it("lists each safety setting of the owner's config the generated home carries (H4)", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({
      ".codex/config.toml": 'approval_policy = "untrusted"\nsandbox_mode = "read-only"\n[shell_environment_policy]\ninherit = "core"\n',
    });
    const inv = await codexInventory("interactive", repo(), []);
    expect(names(inv.items, "rules")).toEqual(["config.toml: approval_policy", "config.toml: sandbox_mode", "config.toml: shell_environment_policy"]);
  });

  it("doesn't list a setting that would widen the suit: it isn't carried", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({ ".codex/config.toml": 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n' });
    expect(names((await codexInventory("interactive", repo(), [])).items, "rules")).toEqual([]);
  });

  describe("skill sources Codex also reads (M1)", () => {
    it("lists a trusted project's .codex/skills, and not an untrusted one's", async () => {
      codexHomeEnv(undefined);
      const r = repo({ ".codex/skills/proj/SKILL.md": SKILL });
      syntheticClaudeHome({ ".codex/config.toml": trust(r, "trusted") });
      const inv = await codexInventory("interactive", r, []);
      const proj = inv.items.find((i) => i.name === "proj")!;
      expect(proj).toMatchObject({ surface: "skills", source: ".codex/skills", hideable: true });
      expect(proj.hideBy).toBe(`skillsConfig:${path.join(r, ".codex", "skills", "proj", "SKILL.md")}`);

      const u = repo({ ".codex/skills/proj/SKILL.md": SKILL });
      syntheticClaudeHome({ ".codex/config.toml": trust(u, "untrusted") });
      expect(names((await codexInventory("interactive", u, [])).items, "skills")).toEqual([]);
    });

    it("lists the admin skills folder", async () => {
      codexHomeEnv(undefined);
      const admin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-codex-admin-")));
      onTestFinished(() => fs.rmSync(admin, { recursive: true, force: true }));
      fs.mkdirSync(path.join(admin, "corp"));
      fs.writeFileSync(path.join(admin, "corp", "SKILL.md"), SKILL);
      const prev = process.env.STRONGSUIT_CODEX_ADMIN_SKILLS;
      process.env.STRONGSUIT_CODEX_ADMIN_SKILLS = admin;
      onTestFinished(() => {
        if (prev === undefined) delete process.env.STRONGSUIT_CODEX_ADMIN_SKILLS;
        else process.env.STRONGSUIT_CODEX_ADMIN_SKILLS = prev;
      });
      syntheticClaudeHome({});
      const corp = (await codexInventory("interactive", repo(), [])).items.find((i) => i.name === "corp")!;
      expect(corp).toMatchObject({ surface: "skills", hideable: true });
      expect(corp.hideBy).toBe(`skillsConfig:${path.join(admin, "corp", "SKILL.md")}`);
    });

    it("a symlinked skill is hidden by its written path and by its real one", async () => {
      codexHomeEnv(undefined);
      const target = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-codex-target-")));
      onTestFinished(() => fs.rmSync(target, { recursive: true, force: true }));
      fs.writeFileSync(path.join(target, "SKILL.md"), SKILL);
      const home = syntheticClaudeHome({});
      fs.mkdirSync(path.join(home, ".agents", "skills"), { recursive: true });
      fs.symlinkSync(target, path.join(home, ".agents", "skills", "linked"), "dir");
      const it = (await codexInventory("interactive", repo(), [])).items.find((i) => i.name === "linked")!;
      expect(it.hideBy).toBe(`skillsConfig:${path.join(home, ".agents", "skills", "linked", "SKILL.md")}\0${path.join(target, "SKILL.md")}`);
    });
  });

  it("gives a clear typed error for a malformed config.toml", async () => {
    codexHomeEnv(undefined);
    const home = syntheticClaudeHome({ ".codex/config.toml": 'model = "gpt"\n[oops\n' });
    const p = codexInventory("interactive", repo(), []);
    await expect(p).rejects.toBeInstanceOf(TomlSyntaxError);
    await expect(p).rejects.toThrow(path.join(home, ".codex", "config.toml"));
  });

  it("gives a clear error for a malformed project config in a trusted project", async () => {
    codexHomeEnv(undefined);
    const r = repo({ ".codex/config.toml": "= nope" });
    syntheticClaudeHome({ ".codex/config.toml": trust(r, "trusted") });
    await expect(codexInventory("interactive", r, [])).rejects.toBeInstanceOf(TomlSyntaxError);
  });

  it("returns an empty inventory when Codex was never set up", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({});
    const inv = await codexInventory("interactive", repo(), []);
    expect(inv.items).toEqual([]);
  });

  it("hashes deterministically and the hash changes with the items", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({ ".codex/skills/a/SKILL.md": SKILL });
    const r = repo();
    const one = await codexInventory("interactive", r, []);
    const two = await codexInventory("interactive", r, []);
    expect(two.hash).toBe(one.hash);
    fs.mkdirSync(path.join(os.homedir(), ".codex", "skills", "b"), { recursive: true });
    fs.writeFileSync(path.join(os.homedir(), ".codex", "skills", "b", "SKILL.md"), SKILL);
    expect((await codexInventory("interactive", r, [])).hash).not.toBe(one.hash);
  });

  it("skips dotfiles and entries without a SKILL.md", async () => {
    codexHomeEnv(undefined);
    syntheticClaudeHome({ ".codex/skills/.hidden/SKILL.md": SKILL, ".codex/skills/nodoc/README.md": "x", ".codex/skills/ok/SKILL.md": SKILL });
    expect(names((await codexInventory("interactive", repo(), [])).items, "skills")).toEqual(["ok"]);
  });
});
