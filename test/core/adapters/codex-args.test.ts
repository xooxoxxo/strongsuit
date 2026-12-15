/** The Codex launch contract (M3 C6): which caller arguments are refused, and what a suit's permissions add to that. */

import { describe, expect, it } from "vitest";
import type { AmbientInventory } from "../../../src/core/adapter.js";
import { codexAdapter } from "../../../src/core/adapters/codex/index.js";
import { parseCodexArgs } from "../../../src/core/adapters/codex/args.js";
import { codexCaps } from "../../../src/core/adapters/codex/probe.js";
import { digestOf } from "../../../src/core/hash.js";
import { builtWithPermissions, useTempHome } from "../helpers.js";

useTempHome();

describe("parseCodexArgs", () => {
  it("passes everything else through, and -c is config, not continue", () => {
    const args = ["-m", "gpt-5", "-c", "model_reasoning_effort=high", "--no-alt-screen", "-i", "a.png", "execute the plan", "exec"];
    expect(parseCodexArgs(args)).toEqual({ refused: [], kept: args, headless: false });
    expect(parseCodexArgs(["-c", 'model="x"']).kept).toEqual(["-c", 'model="x"']);
  });

  it("keeps -s and -a values the suit's permissions decide on", () => {
    const args = ["-s", "read-only", "-a", "never"];
    expect(parseCodexArgs(args)).toEqual({ refused: [], kept: args, headless: false });
  });

  it.each([
    [["-s", "danger-full-access"]],
    [["--sandbox", "danger-full-access"]],
    [["--sandbox=danger-full-access"]],
    [["-sdanger-full-access"]],
    [["-s=danger-full-access"]],
    [["--dangerously-bypass-approvals-and-sandbox"]],
    [["--yolo"]],
    [["--dangerously-bypass-hook-trust"]],
    [["--approve-for-me"]],
    [["-p", "mine"]],
    [["-pmine"]],
    [["--profile", "mine"]],
    [["--profile=mine"]],
    [["--ignore-user-config"]],
    [["-c", "mcp_servers.a.enabled=true"]],
    [["-c", "mcp_servers={}"]],
    [["-cskills.config=[]"]],
    [["-c=skills.bundled.enabled=true"]],
    [["--config=sandbox_mode=x"]],
    [["--config", "sandbox_workspace_write.network_access=true"]],
    [["-c", "approval_policy=never"]],
    [["-c", " approval_policy = never"]],
    [["-c", "approvals_reviewer=auto_review"]],
    [["-c", "features.shell_tool=true"]],
    [["-c", "features={shell_tool=true}"]],
    [["-c", "developer_instructions=x"]],
    [["-c", "plugins.x.enabled=true"]],
    [["-c", "profile=x"]],
    [["-c", "default_permissions=x"]],
    [["-c", "permissions.p.network.enabled=true"]],
    [["-c", "projects./x.trust_level=trusted"]],
    [["--enable", "shell_tool"]],
    [["--disable=shell_tool"]],
    // Connectors, tool suggestions and skill-driven MCP installs are off in every suit (XO-521): the caller can't turn them on.
    [["--enable", "apps"]],
    [["--enable=apps"]],
    [["--enable", "tool_suggest"]],
    [["--enable=skill_mcp_dependency_install"]],
    [["-c", "features.apps=true"]],
    [["-c", "features.apps.enabled=true"]],
    [["--config=features.tool_suggest=true"]],
    [["-c", "features.skill_mcp_dependency_install=true"]],
    [["-c", 'features."apps"=true']],
    [["-c", " features . apps = true"]],
    [["-c", "features={apps=true}"]],
    [["-C", "/elsewhere"]],
    [["--cd=/elsewhere"]],
    [["--worktree"]],
    [["--remote", "ws://x:1"]],
    [["--cloud"]],
    [["--last"]],
    [["--all"]],
  ])("refuses %j and drops it with its value", (args) => {
    const r = parseCodexArgs([...args, "hello"]);
    expect(r.refused).toHaveLength(1);
    expect(r.kept).toEqual(["hello"]);
  });

  it.each([[["exec", "hi"]], [["e", "hi"]], [["resume"]], [["-m", "gpt-5", "fork"]], [["--search", "login"]], [["app-server"]]])(
    "refuses the subcommand in %j",
    (args) => {
      expect(parseCodexArgs(args).refused).toHaveLength(1);
    },
  );

  it("checks arguments after -- too", () => {
    expect(parseCodexArgs(["--", "--yolo"]).refused).toHaveLength(1);
  });

  it("never repeats a refused value in its message", () => {
    const r = parseCodexArgs(["-c", "mcp_servers.a.env.TOKEN=hunter2"]);
    expect(r.refused[0].message).not.toContain("hunter2");
    expect(r.refused[0].message).toContain("mcp_servers");
  });

  it.each([
    [["--future-bypass"]],
    [["--future-bypass=1"]],
    [["-Z"]],
    [["-m", "gpt-5", "--no-sandbox", "go"]],
    [["--", "--future-bypass"]],
    [["--include-non-interactive"]],
  ])("refuses a flag it doesn't know (M2): %j", (args) => {
    const r = parseCodexArgs(args);
    expect(r.refused).toHaveLength(1);
    expect(r.refused[0].message).toContain("isn't a flag");
    expect(r.kept).not.toContain(args.find((a) => a.includes("future") || a === "-Z" || a === "--no-sandbox"));
  });

  it("keeps every flag of the tested set", () => {
    const flags = ["--no-alt-screen", "--no-daemon", "--oss", "--search", "--strict-config", "-h", "--help", "-V", "--version"];
    expect(parseCodexArgs(flags)).toEqual({ refused: [], kept: flags, headless: false });
    const valued = ["--local-provider", "ollama", "--add-dir", "/x", "--model=gpt-5", "--image", "a.png", "b.png", "--disable", "x", "-a", "never"];
    expect(parseCodexArgs(valued).refused).toEqual([]);
  });

  it("refuses --full-auto like any flag it doesn't know: 0.173.0 rejects it (XO-521)", () => {
    for (const args of [["--full-auto"], ["--full-auto", "hello"]]) {
      const r = parseCodexArgs(args);
      expect(r.refused).toHaveLength(1);
      expect(r.refused[0].message).toContain("isn't a flag");
      expect(r.kept).not.toContain("--full-auto");
    }
  });

  it("keeps --enable and -c of other features, and of apps-like names", () => {
    const args = ["--enable", "apps_early_resource_discovery", "-c", "features.web_search_request=false", "--disable", "apps", "-c", "applications=1"];
    expect(parseCodexArgs(args).refused.map((r) => r.arg)).toEqual([]);
  });

  it("keeps --enable of another feature, and of web search (a suit that denies the network refuses it at assessment)", () => {
    expect(parseCodexArgs(["--enable", "web_search_request", "--enable", "other"]).refused).toEqual([]);
  });
});

describe("codex assess: caller arguments that widen the suit", () => {
  const AMBIENT: AmbientInventory = { items: [], hash: digestOf([]) };
  const losses = async (permissions: Record<string, unknown>, args: string[]) =>
    codexAdapter().assess({ suit: await builtWithPermissions(permissions), caps: codexCaps("interactive"), ambient: AMBIENT, args, cwd: "." }).losses;

  it.each([
    [{ shell: "prompt" }, ["-a", "never"]],
    [{ shell: "prompt" }, ["--ask-for-approval=never"]],
    [{ shell: "prompt" }, ["-anever"]],
    [{ filesystem: "read-only" }, ["-s", "workspace-write"]],
    [{ filesystem: "workspace-write" }, ["--add-dir", "/x"]],
    [{ network: "deny" }, ["--search"]],
    // Web search is network access (H2): every way to turn it on is refused with --search.
    [{ network: "deny" }, ["-c", 'web_search="live"']],
    [{ network: "deny" }, ["-c", "web_search=cached"]],
    [{ network: "deny" }, ["--config=tools.web_search=true"]],
    [{ network: "deny" }, ["-c", "tools={web_search=true}"]],
    [{ network: "deny" }, ["-c", "features.web_search_request=true"]],
    [{ network: "deny" }, ["--enable", "web_search_request"]],
    [{ network: "deny" }, ["--enable=web_search"]],
  ])("suit %j refuses %j with a loss that can't be waived", async (permissions, args) => {
    const l = await losses(permissions, args);
    expect(l).toHaveLength(1);
    expect(l[0].waivable).toBe(false);
  });

  it.each([
    [{ shell: "allow" }, ["-a", "never"]],
    [{ shell: "prompt" }, ["-a", "on-request"]],
    [{}, ["-s", "workspace-write", "--search", "--add-dir", "/x"]],
    [{ network: "allow" }, ["--search", "-c", 'web_search="live"', "--enable", "web_search_request"]],
    [{ network: "deny" }, ["--enable", "other_feature", "-c", "model_reasoning_effort=high"]],
  ])("suit %j allows %j", async (permissions, args) => {
    expect(await losses(permissions, args)).toEqual([]);
  });
});

describe("H2: filesystem full next to network deny", () => {
  const AMBIENT: AmbientInventory = { items: [], hash: digestOf([]) };
  it("is a loss that can be waived, not a note: Codex has no sandbox then", async () => {
    const a = codexAdapter().assess({ suit: await builtWithPermissions({ filesystem: "full", network: "deny" }), caps: codexCaps("interactive"), ambient: AMBIENT, args: [], cwd: "." });
    expect(a.losses).toHaveLength(1);
    expect(a.losses[0]).toMatchObject({ code: "permission-unenforced", waivable: true });
    expect(a.losses[0].message).toContain("network=deny");
  });
  it.each([[{ filesystem: "full", network: "allow" }], [{ filesystem: "workspace-write", network: "deny" }]])("%j is fine", async (p) => {
    const a = codexAdapter().assess({ suit: await builtWithPermissions(p), caps: codexCaps("interactive"), ambient: AMBIENT, args: [], cwd: "." });
    expect(a.losses).toEqual([]);
  });
});
