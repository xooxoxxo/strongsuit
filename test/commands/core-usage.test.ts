/** `suit usage [--refresh] [--json]`. Every log line here is invented by hand. */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { libraryDir } from "../../src/core/home.js";
import { recordSession } from "../../src/core/launch/sessions.js";
import { runCli, syntheticClaudeHome, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

const home = useTempHome();
let user: string;
let prevConfig: string | undefined;

beforeEach(() => {
  prevConfig = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  user = syntheticClaudeHome({});
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfig;
});

const at = (day: string): string => new Date(`${day}T12:00:00`).toISOString();
let n = 0;
const tool = (day: string, name: string, input: unknown = {}, extra: Record<string, unknown> = {}, tokens?: number): string =>
  JSON.stringify({
    type: "assistant",
    requestId: `req-${++n}`,
    timestamp: at(day),
    message: {
      content: [{ type: "tool_use", id: `tool-${n}`, name, input }],
      ...(tokens === undefined ? {} : { usage: { output_tokens: tokens } }),
    },
    ...extra,
  }) + "\n";
const skill = (day: string, name: string, tokens?: number): string =>
  tool(day, "Skill", { skill: name }, { attributionSkill: name }, tokens);
const typed = (day: string, name: string): string =>
  JSON.stringify({ type: "user", timestamp: at(day), message: { content: `<command-name>/${name}</command-name>` } }) + "\n";

function log(rel: string, body: string): void {
  const file = path.join(user, ".claude", "projects", rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

async function usage(...flags: string[]) {
  const r = await runCli(["usage", "--json", ...flags]);
  expect(r.code).toBe(0);
  expect(r.stdout.trimEnd().split("\n")).toHaveLength(1);
  return { ...r, doc: JSON.parse(r.stdout) };
}

describe("suit usage", () => {
  it("no index yet gives updatedAt null and no items", async () => {
    log("p/a.jsonl", skill("2026-03-10", "a"));
    const r = await usage();
    expect(r.doc).toEqual({ state: "ok", updatedAt: null, busy: false, logs: { read: 0, total: 0 }, items: [] });
    expect(r.stderr).toBe("");
    expect(fs.existsSync(path.join(home(), "usage"))).toBe(false);
  });

  it("refresh reports progress on stderr and one document on stdout", async () => {
    for (let i = 0; i < 10; i++) log(`p/${i}.jsonl`, skill("2026-03-10", "a"));
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const r = await usage("--refresh");
    // The clock stands still: the first line, then the last one, which is always printed.
    expect(r.stderr).toBe("progress 1 10\nprogress 10 10\n");
    expect(r.doc.logs).toEqual({ read: 10, total: 10 });
    expect(r.doc.busy).toBe(false);
    expect(Number.isNaN(Date.parse(r.doc.updatedAt))).toBe(false);
    expect((await usage()).doc.logs).toEqual({ read: 10, total: 10 });
  });

  it("sums over logs and days", async () => {
    recordSession({ id: "mine", suit: "s", harness: "claude", cwd: "/x", launchedAt: at("2026-03-10"), artifactKey: "k" });
    log("p/mine.jsonl", skill("2026-03-10", "a", 5) + tool("2026-03-11", "Agent", { subagent_type: "rev" }));
    log("p/else.jsonl", skill("2026-03-10", "a", 7) + skill("2026-03-12", "a", 1) + typed("2026-03-11", "ship"));
    const { doc } = await usage("--refresh");
    expect(doc.items).toEqual([
      {
        kind: "skills",
        name: "a",
        uses: 3,
        usesInSuits: 1,
        lastUsed: "2026-03-12",
        outputTokens: 13,
        days: [
          ["2026-03-10", 2],
          ["2026-03-12", 1],
        ],
      },
      { kind: "agents", name: "rev", uses: 1, usesInSuits: 1, lastUsed: "2026-03-11", days: [["2026-03-11", 1]] },
      { kind: "commands", name: "ship", uses: 1, usesInSuits: 0, lastUsed: "2026-03-11", days: [["2026-03-11", 1]] },
    ]);
  });

  it("keeps the 30 most recent days with a use", async () => {
    const days = Array.from({ length: 32 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
    log("p/a.jsonl", days.map((d) => skill(d, "a")).join(""));
    const [item] = (await usage("--refresh")).doc.items;
    expect(item.uses).toBe(32);
    expect(item.days).toEqual(days.slice(2).map((d) => [d, 1]));
  });

  it("reports an MCP server by its one configured name", async () => {
    fs.mkdirSync(path.join(libraryDir(), "mcp"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "mcp", "my.lib.yaml"), "command: node\n");
    writeSuit("web", "version: 2\nname: web\nmcp:\n  in.suit: {command: node}\n  two.ways: {command: node}\n");
    writeSuit("api", "version: 2\nname: api\nmcp:\n  in.suit: {command: node}\n");
    writeSuit("other", "version: 2\nname: other\nmcp:\n  two_ways: {command: node}\n");
    writeSuit("broken", "version: 2\nname: [\n");
    log(
      "p/a.jsonl",
      ["my_lib", "in_suit", "two_ways", "unknown"].map((s) => tool("2026-03-10", `mcp__${s}__go`)).join(""),
    );
    const names = (await usage("--refresh")).doc.items.map((i: { name: string }) => i.name);
    expect(names.sort()).toEqual(["in.suit", "my.lib", "two_ways", "unknown"]);
  });

  it("counts a skill typed as a slash command as the skill", async () => {
    writeLibraryFile("skills", "lib", { "SKILL.md": "x" });
    writeLibraryFile("skills", "both", { "SKILL.md": "x" });
    fs.mkdirSync(path.join(libraryDir(), "commands"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "commands", "both.md"), "x");
    for (const rel of ["skills/mine/SKILL.md", "skills/own/SKILL.md", "commands/own.md"]) {
      fs.mkdirSync(path.dirname(path.join(user, ".claude", rel)), { recursive: true });
      fs.writeFileSync(path.join(user, ".claude", rel), "x");
    }
    log("p/a.jsonl", skill("2026-03-10", "lib", 4) + ["lib", "both", "mine", "own", "none"].map((c) => typed("2026-03-10", c)).join(""));
    const items = (await usage("--refresh")).doc.items.map((i: { kind: string; name: string; uses: number; outputTokens?: number }) => [
      i.kind,
      i.name,
      i.uses,
      i.outputTokens,
    ]);
    expect(items).toEqual([
      ["skills", "lib", 2, 4],
      ["commands", "both", 1, undefined],
      ["skills", "mine", 1, 0],
      ["commands", "none", 1, undefined],
      ["commands", "own", 1, undefined],
    ]);
  });

  it("looks for typed skills and commands in CLAUDE_CONFIG_DIR", async () => {
    const config = path.join(user, "config");
    process.env.CLAUDE_CONFIG_DIR = config;
    for (const rel of ["skills/moved/SKILL.md", "skills/own/SKILL.md", "commands/own.md"]) {
      fs.mkdirSync(path.dirname(path.join(config, rel)), { recursive: true });
      fs.writeFileSync(path.join(config, rel), "x");
    }
    fs.mkdirSync(path.join(config, "projects", "p"), { recursive: true });
    fs.writeFileSync(path.join(config, "projects", "p", "a.jsonl"), typed("2026-03-10", "moved") + typed("2026-03-10", "own"));
    const items = (await usage("--refresh")).doc.items.map((i: { kind: string; name: string }) => `${i.kind} ${i.name}`);
    expect(items).toEqual(["skills moved", "commands own"]);
  });

  it("joins a typed name to a skill the logs know, unless a command file has the name", async () => {
    fs.mkdirSync(path.join(user, ".claude", "commands"), { recursive: true });
    fs.writeFileSync(path.join(user, ".claude", "commands", "cmd.md"), "x");
    log("p/a.jsonl", typed("2026-03-10", "bundled") + typed("2026-03-10", "cmd"));
    log("p/b.jsonl", skill("2026-03-11", "bundled", 6) + skill("2026-03-11", "cmd", 2));
    const items = (await usage("--refresh")).doc.items.map((i: { kind: string; name: string; uses: number; outputTokens?: number }) => [
      i.kind,
      i.name,
      i.uses,
      i.outputTokens,
    ]);
    expect(items).toEqual([
      ["skills", "bundled", 2, 6],
      ["commands", "cmd", 1, undefined],
      ["skills", "cmd", 1, 2],
    ]);
  });

  it("refresh with no logs on disk reports 0 of 0", async () => {
    const r = await usage("--refresh");
    expect(r.stderr).toBe("progress 0 0\n");
    expect(r.doc.logs).toEqual({ read: 0, total: 0 });
  });

  it("refresh counts only the logs on disk, not deleted ones still in the index", async () => {
    log("p/a.jsonl", skill("2026-03-10", "a"));
    await usage("--refresh");
    fs.rmSync(path.join(user, ".claude", "projects", "p", "a.jsonl"));
    const r = await usage("--refresh");
    expect(r.stderr).toBe("progress 0 0\n");
    expect(r.doc).toMatchObject({ logs: { read: 0, total: 0 }, items: [{ name: "a", uses: 1 }] });
  });

  it("says no uses found after a refresh that found none", async () => {
    expect((await runCli(["usage", "--refresh"])).stdout).toBe("no uses found\n");
  });

  it("gives the saved index with busy true while another refresh runs", async () => {
    log("p/a.jsonl", skill("2026-03-10", "a"));
    await usage("--refresh");
    log("p/b.jsonl", skill("2026-03-10", "a"));
    fs.writeFileSync(path.join(home(), "usage", "refresh.pid"), String(process.ppid));
    const r = await usage("--refresh");
    expect(r.doc).toMatchObject({ state: "ok", busy: true, logs: { read: 1, total: 1 }, items: [{ name: "a", uses: 1 }] });
    expect(r.stderr).toBe("");
  });

  it("prints one error document", async () => {
    fs.mkdirSync(path.join(home(), "usage", "logs.jsonl"), { recursive: true });
    const r = await runCli(["usage", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: expect.stringContaining("EISDIR") });
  });

  it("prints a table sorted by uses without --json", async () => {
    expect((await runCli(["usage"])).stdout).toBe("no usage saved yet: suit usage --refresh\n");
    log("p/a.jsonl", skill("2026-03-10", "one", 9) + skill("2026-03-10", "two") + skill("2026-03-11", "two"));
    const r = await runCli(["usage", "--refresh"]);
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n").map((l) => l.trim().split(/\s+/))).toEqual([
      ["KIND", "NAME", "USES", "IN", "SUITS", "LAST", "USED", "OUTPUT", "TOKENS"],
      ["skills", "two", "2", "0", "2026-03-11", "0"],
      ["skills", "one", "1", "0", "2026-03-10", "9"],
      [""],
    ]);
  });
});
