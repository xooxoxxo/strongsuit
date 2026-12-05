/**
 * `suit run` and `suit resume` on the core (plan Task 14), through `runCli`.
 * The `claude` here is `test/core/e2e/fake-claude.mjs` on `PATH` (never a
 * model call); every spawn has a hard timeout.
 */

import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { parseClaudeArgs } from "../../src/core/adapters/claude/args.js";
import { depsDir, strongsuitHome } from "../../src/core/home.js";
import { latestSessionFor, recordSession, sessionById, sessionHome } from "../../src/core/launch/sessions.js";
import { readLockV2, type SuitLock } from "../../src/core/lock.js";
import {
  FIXTURE_SERVER_MJS,
  makeWritableRecursive,
  outsideDir,
  pendingBatchSuit,
  reviewedLocal,
  runCli,
  syntheticClaudeHome,
  useTempHome,
  withFakeClaudeOnPath,
  writeSuit,
} from "../core/helpers.js";

useTempHome();

const T = 60_000;

/** Runs the test in `dir` (a fresh outside dir by default); the previous cwd comes back when it ends. */
function inDir(dir = outsideDir()): string {
  const prev = process.cwd();
  process.chdir(dir);
  onTestFinished(() => process.chdir(prev));
  return dir;
}

const lines = (file: string): Record<string, any>[] =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));

const started = (markers: string): string[] => lines(markers).map((m) => m.name);

function entry(name: string): SuitLock | undefined {
  const read = readLockV2();
  return read.state === "ok" ? read.lock.suits[name] : undefined;
}

const server = (n: string): string => `  ${n}: {command: '${FIXTURE_SERVER_MJS}', args: [${n}]}\n`;

/** An unreviewed local suit `s` (as `suit new` leaves it): skill `a` and server `one`. */
const unreviewed = (): void => pendingBatchSuit("s");

/** A reviewed `s` with server `one`, then server `two` added to the suit file. */
async function withAddedServer(): Promise<void> {
  await reviewedLocal("s", `skills: [a]\nmcp:\n${server("one")}`, { a: "first" });
  writeSuit("s", `version: 2\nname: s\nskills: [a]\nmcp:\n${server("one")}${server("two")}`);
}

describe.skipIf(process.platform === "win32")("suit run", () => {
  it(
    "the first run of an unreviewed local suit with a terminal asks once and launches",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { logFile, markers } = withFakeClaudeOnPath();
      unreviewed();
      const r = await runCli(["run", "s"], { tty: true, answers: [true] });
      expect(r.code).toBe(0);
      expect(r.prompts).toEqual(["Approve mcp:one?"]);
      expect(lines(logFile)).toHaveLength(1);
      expect(started(markers)).toEqual(["one"]);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/^wearing s@[0-9a-f]{8} /m);
    },
    T,
  );

  it(
    "with --no-input an unreviewed suit exits 3 naming suit review, before anything is written",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { logFile } = withFakeClaudeOnPath();
      unreviewed();
      const before = entry("s");
      const r = await runCli(["run", "s", "--no-input"], { tty: true });
      expect(r.code).toBe(3);
      expect(r.stderr).toContain("suit 's' needs review: run 'suit review s'");
      expect(r.prompts).toEqual([]);
      expect(entry("s")).toEqual(before);
      expect(fs.readFileSync(logFile, "utf8")).toBe("");
    },
    T,
  );

  it(
    "after a SKILL.md edit it takes the new text with no prompt",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { logFile } = withFakeClaudeOnPath();
      const { roots } = await reviewedLocal("s", "skills: [a]\n", { a: "old text" });
      fs.writeFileSync(path.join(roots.a, "SKILL.md"), "new text");
      const r = await runCli(["run", "s", "--no-input"]);
      expect(r.code).toBe(0);
      expect(r.prompts).toEqual([]);
      expect(r.stderr).toContain("updated skills:a");
      expect(r.stderr).not.toContain("changed since review");
      const [call] = lines(logFile);
      const pluginDir = call.argv[call.argv.indexOf("--plugin-dir") + 1];
      expect(fs.readFileSync(path.join(pluginDir, "skills", "a", "SKILL.md"), "utf8")).toBe("new text");
    },
    T,
  );

  it(
    "after adding a server, a terminal gets one prompt listing only that server, and it starts",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { markers } = withFakeClaudeOnPath();
      await withAddedServer();
      const r = await runCli(["run", "s"], { tty: true, answers: [true] });
      expect(r.code).toBe(0);
      expect(r.prompts).toEqual(["Approve mcp:two?"]);
      expect(started(markers).sort()).toEqual(["one", "two"]);
    },
    T,
  );

  it(
    "without input the added server waits: the launch goes on without it, and nothing is refused",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { markers } = withFakeClaudeOnPath();
      await withAddedServer();
      const r = await runCli(["run", "s", "--no-input"], { tty: true });
      expect(r.code).toBe(0);
      expect(r.prompts).toEqual([]);
      expect(r.stderr).toContain("s has 1 change waiting for your approval: run 'suit review s'");
      expect(started(markers)).toEqual(["one"]);
      const pins = Object.values(entry("s")!.items);
      expect(pins.some((p) => p.via === "refused")).toBe(false);
      expect(Object.keys(entry("s")!.items)).not.toContain("mcp:two");
    },
    T,
  );

  it(
    "a no is recorded as a refusal: the next run neither asks nor starts that server",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { markers } = withFakeClaudeOnPath();
      await withAddedServer();
      const first = await runCli(["run", "s"], { tty: true, answers: [false] });
      expect(first.code).toBe(0);
      expect(first.prompts).toEqual(["Approve mcp:two?"]);
      expect(entry("s")!.items["mcp:two"].via).toBe("refused");

      const second = await runCli(["run", "s"], { tty: true });
      expect(second.code).toBe(0);
      expect(second.prompts).toEqual([]);
      expect(second.stderr).not.toContain("waiting for your approval");
      expect(started(markers)).toEqual(["one", "one"]);
    },
    T,
  );

  it(
    "a refused restriction exits 5 and launches nothing",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { logFile } = withFakeClaudeOnPath();
      await reviewedLocal("s", "skills: [a]\n", { a: "x" });
      writeSuit("s", "version: 2\nname: s\nskills: [a]\nhooks:\n  - {event: stop, command: 'true'}\n");
      const r = await runCli(["run", "s"], { tty: true, answers: [false] });
      expect(r.code).toBe(5);
      expect(r.stderr).toContain("refused; the lock and the previous snapshot are unchanged:");
      expect(fs.readFileSync(logFile, "utf8")).toBe("");
    },
    T,
  );

  it(
    "a missing dependency copy of an unchanged server is fetched again before the launch (R30)",
    async () => {
      syntheticClaudeHome({});
      inDir();
      withFakeClaudeOnPath();
      await reviewedLocal("s", "mcp:\n  x: {command: npx, args: [-y, pkg]}\n", {});
      const copies = fs.readdirSync(depsDir()).filter((n) => !n.startsWith("."));
      expect(copies).toHaveLength(1);
      makeWritableRecursive(path.join(depsDir(), copies[0]));
      fs.rmSync(path.join(depsDir(), copies[0]), { recursive: true });

      const r = await runCli(["run", "s", "--no-input"]);
      expect(r.code).toBe(0);
      expect(r.prompts).toEqual([]);
      expect(fs.existsSync(path.join(depsDir(), copies[0]))).toBe(true);
      expect(r.stderr).not.toContain("dependency copy");
    },
    T,
  );

  it(
    "with no suit named, a .suitrc is only a suggestion (exit 2)",
    async () => {
      const dir = inDir();
      await reviewedLocal("s", "", {});
      fs.writeFileSync(path.join(dir, ".suitrc"), "s\n");
      const r = await runCli(["run"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("this directory suggests suit 's'");
      expect(r.stderr).toContain("run 'suit run s'");
    },
    T,
  );

  it("with no suit named and no .suitrc it exits 2 listing the suits", async () => {
    inDir();
    await reviewedLocal("s", "", {});
    const r = await runCli(["run"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("name a suit: suit run <suit> (suits: s)");
  });

  it("an unknown suit exits 2 and lists the suits", async () => {
    inDir();
    await reviewedLocal("s", "", {});
    await reviewedLocal("t", "", {});
    const r = await runCli(["run", "nosuch"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("no suit 'nosuch' (suits: s, t)");
  });

  it(
    "-- --settings x exits 4 with the argument rule's message, before any review",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { logFile } = withFakeClaudeOnPath();
      unreviewed();
      const r = await runCli(["run", "s", "--", "--settings", "x"], { tty: true });
      expect(r.code).toBe(4);
      expect(r.prompts).toEqual([]);
      const [refusal] = parseClaudeArgs(["--settings", "x"]).refused;
      expect(r.stderr).toContain(refusal.message);
      expect(entry("s")?.snapshot).toBeUndefined();
      expect(fs.readFileSync(logFile, "utf8")).toBe("");
    },
    T,
  );

  it(
    "a failed spawn exits 1 naming why, and leaves no session behind (R41)",
    async () => {
      syntheticClaudeHome({});
      const repo = inDir();
      withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      const failing = (() => {
        const child = new EventEmitter() as ChildProcess;
        process.nextTick(() => child.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" })));
        return child;
      }) as unknown as typeof import("node:child_process").spawn;
      const r = await runCli(["run", "s"], { spawn: failing });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("claude didn't start: spawn claude ENOENT");
      expect(latestSessionFor(repo)).toBeUndefined();
      const dir = path.join(strongsuitHome(), "sessions");
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    },
    T,
  );

  it(
    "a launch sweeps a secret file a killed launcher left in a dead session (m2)",
    async () => {
      syntheticClaudeHome({});
      inDir();
      withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
      recordSession({ id: "old", suit: "s", harness: "claude", cwd: "/", launchedAt: new Date().toISOString(), artifactKey: "a".repeat(64), pid: dead });
      fs.mkdirSync(sessionHome("old"), { recursive: true, mode: 0o700 });
      const stale = path.join(sessionHome("old"), "claude-mcp-secret.0123abcd.json");
      fs.writeFileSync(stale, "{}\n", { mode: 0o600 });
      const at = new Date(Date.now() - 10 * 60_000);
      fs.utimesSync(stale, at, at);
      expect((await runCli(["run", "s"])).code).toBe(0);
      expect(fs.existsSync(stale)).toBe(false);
    },
    T,
  );

  it(
    "forwards claude's exit code",
    async () => {
      syntheticClaudeHome({});
      inDir();
      withFakeClaudeOnPath();
      const prev = process.env.FAKE_CLAUDE_EXIT;
      process.env.FAKE_CLAUDE_EXIT = "7";
      onTestFinished(() => {
        if (prev === undefined) delete process.env.FAKE_CLAUDE_EXIT;
        else process.env.FAKE_CLAUDE_EXIT = prev;
      });
      await reviewedLocal("s", "", {});
      expect((await runCli(["run", "s"])).code).toBe(7);
    },
    T,
  );
});

describe.skipIf(process.platform === "win32")("suit resume", () => {
  it(
    "resumes the latest session here in its own suit; --continue is the same",
    async () => {
      syntheticClaudeHome({});
      const repo = inDir();
      const { logFile } = withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      await reviewedLocal("t", "", {});
      expect((await runCli(["run", "s"])).code).toBe(0);
      const first = latestSessionFor(repo)!;
      fs.writeFileSync(path.join(repo, ".suitrc"), "t\n");

      expect((await runCli(["resume"])).code).toBe(0);
      expect((await runCli(["run", "--continue"])).code).toBe(0);
      expect((await runCli(["resume", first.id])).code).toBe(0);
      const calls = lines(logFile);
      expect(calls).toHaveLength(4);
      for (const c of calls.slice(1)) {
        expect(c.argv.slice(-2)).toEqual(["--resume", first.id]);
        expect(c.env.STRONGSUIT_SUIT).toBe("s");
      }
    },
    T,
  );

  it(
    "a resume with a security loss is blocked with the hint, and launches with --allow-degraded-security (R42)",
    async () => {
      syntheticClaudeHome({});
      const repo = inDir();
      const { logFile } = withFakeClaudeOnPath();
      await reviewedLocal("ro", "permissions: {filesystem: read-only, shell: prompt}\n", {});
      const blocked = await runCli(["run", "ro"]);
      expect(blocked.code).toBe(4);
      const digest = /--allow-degraded-security ([0-9a-f]{64})/.exec(blocked.stderr)![1];
      expect((await runCli(["run", "ro", "--allow-degraded-security", digest])).code).toBe(0);
      const id = latestSessionFor(repo)!.id;

      const again = await runCli(["resume"]);
      expect(again.code).toBe(4);
      expect(again.stderr).toContain(`to launch anyway with exactly these losses: --allow-degraded-security ${digest}`);
      expect((await runCli(["resume", "--allow-degraded-security", digest])).code).toBe(0);
      expect((await runCli(["run", "--continue", "--allow-degraded-security", digest])).code).toBe(0);
      const calls = lines(logFile);
      expect(calls).toHaveLength(3);
      for (const c of calls.slice(1)) expect(c.argv.slice(-2)).toEqual(["--resume", id]);
    },
    T,
  );

  it(
    "resume <id> from another directory exits 2 naming where it started; there, it resumes and keeps launchedAt (m1)",
    async () => {
      syntheticClaudeHome({});
      const repo = inDir();
      const { logFile } = withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      expect((await runCli(["run", "s"])).code).toBe(0);
      const first = latestSessionFor(repo)!;

      process.chdir(outsideDir());
      const elsewhere = await runCli(["resume", first.id]);
      expect(elsewhere.code).toBe(2);
      expect(elsewhere.stderr).toContain(`session ${first.id} started in ${repo}; cd there and resume`);
      expect(lines(logFile)).toHaveLength(1);
      expect(sessionById(first.id)).toEqual(first);

      process.chdir(repo);
      expect((await runCli(["resume", first.id])).code).toBe(0);
      expect(lines(logFile)).toHaveLength(2);
      expect(sessionById(first.id)).toMatchObject({ cwd: repo, launchedAt: first.launchedAt });
    },
    T,
  );

  it("an id suit run didn't start exits 2 and points at claude --resume", async () => {
    inDir();
    const r = await runCli(["resume", "abc-123"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("session abc-123 wasn't started by 'suit run'; resume it with 'claude --resume abc-123'");
  });

  it("no session here exits 2", async () => {
    inDir();
    const r = await runCli(["resume"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("no session started by 'suit run' in this directory");
  });
});
