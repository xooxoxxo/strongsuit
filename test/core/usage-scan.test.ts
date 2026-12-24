// Every log line here is invented by hand; none is copied from a real log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordSession } from "../../src/core/launch/sessions.js";
import { readUsage } from "../../src/core/usage/index-file.js";
import { refreshUsage } from "../../src/core/usage/scan.js";
import { syntheticClaudeHome, useTempHome } from "./helpers.js";

const home = useTempHome();
let claude: string;
let prevConfig: string | undefined;

beforeEach(() => {
  prevConfig = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  claude = path.join(syntheticClaudeHome({}), ".claude");
});
afterEach(() => {
  if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfig;
});

const quiet = { onProgress: () => {} };
const AT = "2026-03-10T12:00:00.000Z";
let n = 0;
const skill = (name: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: "assistant",
    requestId: `req-${++n}`,
    timestamp: AT,
    message: { content: [{ type: "tool_use", id: `tool-${n}`, name: "Skill", input: { skill: name } }] },
    ...extra,
  }) + "\n";

/** Writes a log under `projects/`, `age` minutes old. */
function log(rel: string, body: string, age = 0): string {
  const file = path.join(claude, "projects", rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  const at = new Date(Date.now() - age * 60_000);
  fs.utimesSync(file, at, at);
  return file;
}

const indexFile = (): string => path.join(home(), "usage", "logs.jsonl");
const uses = (rel: string): Record<string, number> => {
  const found = readUsage().logs.find((l) => l.path === rel);
  return Object.fromEntries(Object.entries(found?.counts ?? {}).map(([k, days]) => [k, Object.values(days).reduce((a, [u]) => a + u, 0)]));
};

describe("refreshUsage", () => {
  it("has no index before the first refresh", () => {
    expect(readUsage()).toEqual({ logs: [], total: 0, updatedAt: null });
  });

  it("indexes nothing, without error, when there are no logs", async () => {
    expect(await refreshUsage(quiet)).toEqual({ complete: true });
    expect(readUsage().total).toBe(0);
  });

  it("stopping after two of three logs keeps two", async () => {
    log("p/old.jsonl", skill("a"), 30);
    log("p/new.jsonl", skill("b"), 10);
    log("p/mid.jsonl", skill("c"), 20);
    const stop = new Error("stop");
    await expect(
      refreshUsage({
        onProgress: (read) => {
          if (read === 2) throw stop;
        },
      }),
    ).rejects.toBe(stop);
    expect(readUsage().total).toBe(2);
    // The stopped refresh let go of its lock.
    expect(await refreshUsage(quiet)).toEqual({ complete: true });
    expect(readUsage().total).toBe(3);
  });

  it("reads the newest logs first", async () => {
    for (let i = 0; i < 8; i++) log(`p/${i}.jsonl`, skill("a"), i);
    let stopped = false;
    await refreshUsage({
      onProgress: (read) => {
        if (read === 1) {
          stopped = true;
          throw new Error("stop");
        }
      },
    }).catch(() => {});
    expect(stopped).toBe(true);
    // One of the four read at once, so never one of the four oldest.
    expect(["p/0.jsonl", "p/1.jsonl", "p/2.jsonl", "p/3.jsonl"]).toContain(readUsage().logs[0]!.path);
  });

  it("reports progress up to the number of logs, unchanged ones included", async () => {
    log("p/a.jsonl", skill("a"));
    await refreshUsage(quiet);
    log("p/b.jsonl", skill("a"));
    const seen: [number, number][] = [];
    await refreshUsage({ onProgress: (read, total) => seen.push([read, total]) });
    expect(seen).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it("the second refresh reads only new bytes", async () => {
    const file = log("p/a.jsonl", skill("aaa"), 5);
    await refreshUsage(quiet);
    const written = fs.statSync(indexFile()).size;
    await refreshUsage(quiet);
    expect(fs.statSync(indexFile()).size).toBe(written);
    // Same length, other name: reading the old bytes again would show it.
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("aaa", "zzz") + skill("bbb"));
    await refreshUsage(quiet);
    expect(uses("p/a.jsonl")).toEqual({ "skills:aaa": 1, "skills:bbb": 1 });
  });

  it("adds new uses of the same item to the old count", async () => {
    const file = log("p/a.jsonl", skill("a"), 5);
    await refreshUsage(quiet);
    fs.appendFileSync(file, skill("a"));
    await refreshUsage(quiet);
    expect(uses("p/a.jsonl")).toEqual({ "skills:a": 2 });
  });

  it("a truncated log is counted again, not twice", async () => {
    const file = log("p/a.jsonl", skill("a") + skill("b"), 5);
    await refreshUsage(quiet);
    fs.writeFileSync(file, skill("a"));
    await refreshUsage(quiet);
    expect(uses("p/a.jsonl")).toEqual({ "skills:a": 1 });
  });

  it("a deleted log keeps its counts", async () => {
    const file = log("p/a.jsonl", skill("a"));
    await refreshUsage(quiet);
    fs.rmSync(file);
    await refreshUsage(quiet);
    expect(uses("p/a.jsonl")).toEqual({ "skills:a": 1 });
  });

  it("marks logs of known sessions, subagent logs included", async () => {
    const base = { suit: "s", harness: "claude" as const, cwd: "/x", launchedAt: AT, artifactKey: "k" };
    recordSession({ ...base, id: "mine" });
    recordSession({ ...base, id: "other", nativeId: "native" });
    log("p/mine.jsonl", skill("a"));
    log("p/native.jsonl", skill("a"));
    log("p/mine/subagents/agent-1.jsonl", skill("a"));
    log("p/mine/subagents/deeper/agent-2.jsonl", skill("a"));
    log("p/else.jsonl", skill("a"));
    log("p/else/subagents/mine.jsonl", skill("a"));
    await refreshUsage(quiet);
    expect(Object.fromEntries(readUsage().logs.map((l) => [l.path, l.inSuits]))).toEqual({
      "p/mine.jsonl": true,
      "p/native.jsonl": true,
      "p/mine/subagents/agent-1.jsonl": true,
      "p/mine/subagents/deeper/agent-2.jsonl": true,
      "p/else.jsonl": false,
      "p/else/subagents/mine.jsonl": false,
    });
  });

  it("a log once marked as in a suit stays so when read again", async () => {
    recordSession({ suit: "s", harness: "claude", cwd: "/x", launchedAt: AT, artifactKey: "k", id: "mine" });
    const file = log("p/mine.jsonl", skill("a") + skill("a"), 5);
    await refreshUsage(quiet);
    fs.rmSync(path.join(home(), "sessions"), { recursive: true });
    fs.appendFileSync(file, skill("a"));
    await refreshUsage(quiet);
    expect(readUsage().logs[0]!.inSuits).toBe(true);
    // Shorter, so counted again from the start.
    fs.writeFileSync(file, skill("a"));
    await refreshUsage(quiet);
    expect(readUsage().logs[0]!.inSuits).toBe(true);
  });

  it("takes over a lock written before the last boot, whoever has its pid now", async () => {
    log("p/a.jsonl", skill("a"));
    const lock = path.join(home(), "usage", "refresh.pid");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, String(process.ppid));
    const beforeBoot = new Date(Date.now() - os.uptime() * 1000 - 60_000);
    fs.utimesSync(lock, beforeBoot, beforeBoot);
    expect(await refreshUsage(quiet)).toEqual({ complete: true });
  });

  it("removes what a killed rewrite left behind", async () => {
    fs.mkdirSync(path.join(home(), "usage"), { recursive: true });
    fs.writeFileSync(`${indexFile()}.tmp-0badc0de`, "left");
    await refreshUsage(quiet);
    expect(fs.readdirSync(path.join(home(), "usage"))).toEqual([]);
  });

  it("honours CLAUDE_CONFIG_DIR", async () => {
    claude = path.join(home(), "config");
    process.env.CLAUDE_CONFIG_DIR = claude;
    log("p/a.jsonl", skill("a"));
    await refreshUsage(quiet);
    expect(readUsage().logs.map((l) => l.path)).toEqual(["p/a.jsonl"]);
  });

  it.skipIf(process.platform === "win32")("does not follow links, and reads only .jsonl files", async () => {
    log("p/a.jsonl", skill("a"));
    log("p/notes.txt", skill("a"));
    const outside = path.join(home(), "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "o.jsonl"), skill("a"));
    fs.symlinkSync(outside, path.join(claude, "projects", "linked"));
    fs.symlinkSync(path.join(outside, "o.jsonl"), path.join(claude, "projects", "p", "l.jsonl"));
    await refreshUsage(quiet);
    expect(readUsage().logs.map((l) => l.path)).toEqual(["p/a.jsonl"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("skips a log it cannot read", async () => {
    log("p/a.jsonl", skill("a"));
    fs.chmodSync(log("p/b.jsonl", skill("b")), 0o000);
    expect(await refreshUsage(quiet)).toEqual({ complete: true });
    expect(readUsage().logs.map((l) => l.path)).toEqual(["p/a.jsonl"]);
  });

  it("two refreshes at once do not corrupt the file", async () => {
    for (let i = 0; i < 20; i++) log(`p/${i}.jsonl`, skill("a"), i);
    const results = await Promise.all([refreshUsage(quiet), refreshUsage(quiet)]);
    expect(results).toEqual([{ complete: true }, { complete: false, busy: true }]);
    const lines = fs.readFileSync(indexFile(), "utf8").trimEnd().split("\n");
    expect(lines.map((l) => JSON.parse(l).path).sort()).toHaveLength(20);
    expect(readUsage().total).toBe(20);
  });

  it("is busy while another running process holds the lock, and takes a dead one over", async () => {
    log("p/a.jsonl", skill("a"));
    const lock = path.join(home(), "usage", "refresh.pid");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, String(process.ppid));
    expect(await refreshUsage(quiet)).toEqual({ complete: false, busy: true });
    expect(readUsage().total).toBe(0);
    fs.writeFileSync(lock, "2147483646");
    expect(await refreshUsage(quiet)).toEqual({ complete: true });
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("ignores a torn last line and does not append onto it", async () => {
    log("p/a.jsonl", skill("a"));
    await refreshUsage(quiet);
    fs.appendFileSync(indexFile(), '{"path":"p/torn');
    expect(readUsage().total).toBe(1);
    log("p/b.jsonl", skill("b"));
    await refreshUsage(quiet);
    expect(readUsage().logs.map((l) => l.path).sort()).toEqual(["p/a.jsonl", "p/b.jsonl"]);
  });

  it("rewrites the index compactly once more than half of it is stale", async () => {
    const file = log("p/a.jsonl", skill("a"));
    const count = (): number => fs.readFileSync(indexFile(), "utf8").trimEnd().split("\n").length;
    await refreshUsage(quiet);
    for (let i = 0; i < 2; i++) {
      fs.appendFileSync(file, skill("a"));
      await refreshUsage(quiet);
    }
    expect(count()).toBe(3);
    await refreshUsage(quiet);
    expect(count()).toBe(1);
    expect(uses("p/a.jsonl")).toEqual({ "skills:a": 3 });
    expect(fs.readdirSync(path.join(home(), "usage"))).toEqual(["logs.jsonl"]);
  });

  it("the index holds no text from a log", async () => {
    log(
      "p/a.jsonl",
      JSON.stringify({ type: "user", timestamp: AT, cwd: "/secret-folder", message: { content: "SECRET prompt" } }) +
        "\n" +
        skill("a", { cwd: "/secret-folder", attributionSkill: "a", slug: "SECRET-slug" }) +
        '{"type":"assistant","tool_use" SECRET broken\n',
    );
    await refreshUsage(quiet);
    expect(fs.readFileSync(indexFile(), "utf8")).not.toMatch(/secret/i);
  });

  it.skipIf(process.platform === "win32")("keeps the index private", async () => {
    log("p/a.jsonl", skill("a"));
    await refreshUsage(quiet);
    expect(fs.statSync(indexFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(indexFile())).mode & 0o777).toBe(0o700);
  });
});
