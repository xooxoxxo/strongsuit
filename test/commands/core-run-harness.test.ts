/** `suit run <suit> [harness]` and the adapter registry (M3 C1). */

import fs from "node:fs";
import { describe, expect, it, onTestFinished } from "vitest";
import { adapterFor, ADAPTED_HARNESSES, resolveHarness } from "../../src/core/adapters/index.js";
import { HarnessUnavailableError } from "../../src/core/adapters/errors.js";
import { HarnessUnavailableError as FromClaudeProbe } from "../../src/core/adapters/claude/probe.js";
import { recordSession, sessionHome } from "../../src/core/launch/sessions.js";
import { outsideDir, reviewedLocal, runCli, syntheticClaudeHome, useTempHome, withFakeClaudeOnPath } from "../core/helpers.js";

useTempHome();

function inDir(dir = outsideDir()): string {
  const prev = process.cwd();
  process.chdir(dir);
  onTestFinished(() => process.chdir(prev));
  return dir;
}

describe("adapter registry", () => {
  it("adapterFor(claude) gives the claude adapter", () => {
    expect(adapterFor("claude").harness).toBe("claude");
    expect(ADAPTED_HARNESSES).toEqual(["claude", "codex"]);
  });

  it("adapterFor throws for a harness with no adapter", () => {
    expect(() => adapterFor("agy")).toThrow(/no adapter for harness 'agy' \(adapters: claude, codex\)/);
  });

  it("resolveHarness: none gives claude; unknown and unadapted name the ones that work", () => {
    expect(resolveHarness(undefined)).toEqual({ ok: true, harness: "claude" });
    expect(resolveHarness("claude")).toEqual({ ok: true, harness: "claude" });
    expect(resolveHarness("nosuch")).toEqual({ ok: false, message: "unknown harness 'nosuch' (harnesses that work: claude, codex)" });
    expect(resolveHarness("agy")).toEqual({ ok: false, message: "harness 'agy' can't be launched yet (harnesses that work: claude, codex)" });
  });

  it("HarnessUnavailableError is one class, re-exported from the claude probe", () => {
    expect(FromClaudeProbe).toBe(HarnessUnavailableError);
  });
});

describe.skipIf(process.platform === "win32")("suit run harness argument", () => {
  it("an unknown harness exits 2 naming the ones that work, before any review or launch", async () => {
    inDir();
    await reviewedLocal("s", "", {});
    const r = await runCli(["run", "s", "nosuch"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown harness 'nosuch' (harnesses that work: claude, codex)");
  });

  it("a known harness with no adapter exits 2", async () => {
    inDir();
    await reviewedLocal("s", "", {});
    const r = await runCli(["run", "s", "agy"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("harness 'agy' can't be launched yet (harnesses that work: claude, codex)");
  });

  it(
    "an explicit claude launches the same as no harness",
    async () => {
      syntheticClaudeHome({});
      inDir();
      const { logFile } = withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      const r = await runCli(["run", "s", "claude", "--no-input"]);
      expect(r.code).toBe(0);
      expect(fs.readFileSync(logFile, "utf8").trim().split("\n")).toHaveLength(1);
    },
    60_000,
  );
});

describe("suit resume picks the harness from the session record", () => {
  it("a session recorded on a harness with no adapter exits 2 naming it", async () => {
    const dir = inDir();
    await reviewedLocal("s", "", {});
    sessionHome("abc-1");
    recordSession({ id: "abc-1", suit: "s", harness: "agy", cwd: fs.realpathSync(dir), launchedAt: new Date().toISOString(), artifactKey: "k".repeat(64) });
    const r = await runCli(["resume", "abc-1"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("session abc-1 ran on agy: harness 'agy' can't be launched yet (harnesses that work: claude, codex)");
  });

  it("suit run --continue with a harness that differs from the session's exits 2", async () => {
    const dir = inDir();
    await reviewedLocal("s", "", {});
    recordSession({ id: "abc-2", suit: "s", harness: "codex", cwd: fs.realpathSync(dir), launchedAt: new Date().toISOString(), artifactKey: "k".repeat(64) });
    const r = await runCli(["run", "s", "claude", "--continue"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("the latest session here ran on codex, not claude");
  });
});

describe("shell completion", () => {
  it("offers the adapted harnesses as the word after the suit", async () => {
    const { runCompletion } = await import("../../src/commands/completion.js");
    const out: string[] = [];
    const log = console.log;
    console.log = (m?: unknown) => void out.push(String(m));
    try {
      runCompletion("bash");
      runCompletion("zsh");
    } finally {
      console.log = log;
    }
    const text = out.join("\n");
    expect(text).toContain('compgen -W "claude codex"');
    expect(text).toContain("_values 'harnesses' claude codex");
  });
});
