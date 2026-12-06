/**
 * `suit prune` and CLI hygiene (plan Task 16b, clig.dev): errors on stderr,
 * exit 2 for usage, `--no-input` never prompts, core commands first in the
 * help, and the legacy Claude home under its own variable.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cacheDir, lockFilePath } from "../../src/core/home.js";
import { recordSession, sessionHome } from "../../src/core/launch/sessions.js";
import { outsideDir, pendingBatchSuit, runCli, syntheticClaudeHome, useTempHome, withFakeClaudeOnPath } from "../core/helpers.js";

useTempHome();

const T = 60_000;
const DAY = 24 * 60 * 60 * 1000;

/** A cache artifact `artifacts/<k>` last used `days` ago. */
function staleArtifact(k: string, days: number): string {
  const dir = path.join(cacheDir(), k);
  fs.mkdirSync(path.join(dir, "artifact"), { recursive: true });
  fs.writeFileSync(path.join(dir, "artifact", "settings.json"), "{}\n");
  const index = path.join(cacheDir(), "index.json");
  const doc = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, "utf8")) : {};
  doc[k] = { digest: "a".repeat(64), lastUsed: new Date(Date.now() - days * DAY).toISOString() };
  fs.writeFileSync(index, JSON.stringify(doc));
  return dir;
}

describe("usage errors", () => {
  it("an unknown command exits 2 and writes only to stderr", async () => {
    const r = await runCli(["nosuch"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("unknown command 'nosuch'; see 'suit --help'\n");
  });

  it("an unknown command is escaped", async () => {
    const r = await runCli(["no\nsuch\x1b[2J"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toBe("unknown command 'no\\nsuch\\x1b[2J'; see 'suit --help'\n");
  });

  it("no command prints the help on stdout and exits 0", async () => {
    const r = await runCli([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage");
    expect(r.stderr).toBe("");
  });

  it("suit show with no name exits 2, on stderr only", async () => {
    const r = await runCli(["show"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Missing required argument: suit name");
  });

  it("a legacy command's error goes to stderr and exits 1", async () => {
    const r = await runCli(["legacy-import", outsideDir()]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("No SKILL.md found");
    // The legacy exit code doesn't leak into the next command.
    const next = await runCli(["list"]);
    expect(next.code).toBe(0);
    expect(process.exitCode).toBeUndefined();
  });
});

describe("suit prune", () => {
  /** A secret file in session `id`'s dir, `minutes` old; with `pid`, a record held by it. Returns its path. */
  function secretFile(id: string, minutes: number, pid?: number): string {
    if (pid !== undefined) recordSession({ id, suit: "s", harness: "claude", cwd: "/", launchedAt: new Date().toISOString(), artifactKey: "a".repeat(64), pid });
    fs.mkdirSync(sessionHome(id), { recursive: true, mode: 0o700 });
    const f = path.join(sessionHome(id), "claude-mcp-secret.0123abcd.json");
    fs.writeFileSync(f, "{}\n", { mode: 0o600 });
    const at = new Date(Date.now() - minutes * 60_000);
    fs.utimesSync(f, at, at);
    return f;
  }
  const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid!;

  it("sweeps secret files a killed launcher left (m2): --dry-run lists them, prune removes them; a live or just-written one stays", async () => {
    const dead = secretFile("dead", 10, deadPid());
    const orphan = secretFile("orphan", 10);
    const live = secretFile("live", 10, process.pid);
    const fresh = secretFile("fresh", 0, deadPid());
    const dry = await runCli(["prune", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("would remove sessions/dead/claude-mcp-secret.0123abcd.json");
    expect(dry.stdout).toContain("would remove sessions/orphan/claude-mcp-secret.0123abcd.json");
    expect(dry.stdout).not.toMatch(/sessions\/(live|fresh)\//);
    expect([dead, orphan, live, fresh].map((f) => fs.existsSync(f))).toEqual([true, true, true, true]);

    const r = await runCli(["prune"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("removed sessions/dead/claude-mcp-secret.0123abcd.json");
    expect([dead, orphan, live, fresh].map((f) => fs.existsSync(f))).toEqual([false, false, true, true]);
  });

  it("--dry-run lists what would go and keeps it", async () => {
    const stale = staleArtifact("1".repeat(64), 30);
    const fresh = staleArtifact("2".repeat(64), 1);
    const r = await runCli(["prune", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`would remove artifacts/${"1".repeat(64)}`);
    expect(r.stdout).not.toContain("2".repeat(64));
    expect(r.stdout).toMatch(/kept 1\b/);
    expect(r.stderr).toBe("");
    expect([fs.existsSync(stale), fs.existsSync(fresh)]).toEqual([true, true]);
  });

  it("without --dry-run it removes what nothing needs", async () => {
    const stale = staleArtifact("1".repeat(64), 30);
    const fresh = staleArtifact("2".repeat(64), 1);
    const r = await runCli(["prune"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`removed artifacts/${"1".repeat(64)}`);
    expect(r.stdout).not.toContain("would");
    expect([fs.existsSync(stale), fs.existsSync(fresh)]).toEqual([false, true]);
  });

  it("an empty cache says there is nothing to prune", async () => {
    const r = await runCli(["prune"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("nothing to prune");
  });

  it("a refused prune exits 1 on stderr and removes nothing", async () => {
    const stale = staleArtifact("1".repeat(64), 30);
    fs.mkdirSync(path.dirname(lockFilePath()), { recursive: true });
    fs.writeFileSync(lockFilePath(), "{");
    const r = await runCli(["prune"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("the lock is unreadable; nothing pruned");
    expect(fs.existsSync(stale)).toBe(true);
  });
});

describe("--no-input", () => {
  it("review with a pending batch never calls the prompter", async () => {
    pendingBatchSuit("s");
    const r = await runCli(["review", "s", "--no-input"], { tty: true });
    expect(r.prompts).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "run with a pending batch never calls the prompter",
    async () => {
      syntheticClaudeHome({});
      const prev = process.cwd();
      process.chdir(outsideDir());
      try {
        withFakeClaudeOnPath();
        pendingBatchSuit("s");
        const r = await runCli(["run", "s", "--no-input"], { tty: true });
        expect(r.code).toBe(3);
        expect(r.prompts).toEqual([]);
      } finally {
        process.chdir(prev);
      }
    },
    T,
  );

  it("a legacy picker refuses instead of prompting, even on a terminal", async () => {
    const had = Object.prototype.hasOwnProperty.call(process.stdin, "isTTY");
    const prev = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const r = await runCli(["tailor", "x", "--no-input"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("needs a terminal");
    } finally {
      if (had) process.stdin.isTTY = prev;
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }, 10_000);
});

describe("help", () => {
  it("lists the core commands first, then the legacy ones under their own heading", async () => {
    const r = await runCli(["--help"]);
    expect(r.code).toBe(0);
    const legacyAt = r.stdout.indexOf("Legacy (work on ~/.claude/strongsuit and ~/.claude)");
    expect(legacyAt).toBeGreaterThan(0);
    const at = (cmd: string): number => r.stdout.search(new RegExp(`^ {4}${cmd}\\b`, "m"));
    for (const core of ["new", "import", "show", "list", "status", "review", "run", "resume", "prune", "migrate"]) {
      expect(at(core), core).toBeGreaterThan(0);
      expect(at(core), core).toBeLessThan(legacyAt);
    }
    for (const legacy of ["install", "sync", "adopt", "sets", "up", "off", "init", "restore", "legacy-migrate", "tailor", "legacy-show", "legacy-list"]) {
      expect(at(legacy), legacy).toBeGreaterThan(legacyAt);
    }
  });

  it("completion offers prune, migrate and legacy-migrate", async () => {
    const r = await runCli(["completion", "bash"]);
    for (const c of ["prune", "migrate", "legacy-migrate"]) expect(r.stdout).toMatch(new RegExp(`local commands="[^"]*(?<![\\w-])${c}(?![\\w-])`));
    const z = await runCli(["completion", "zsh"]);
    for (const c of ["prune", "migrate", "legacy-migrate"]) expect(z.stdout).toContain(`'${c}:`);
  });
});

// Last: it resets the module registry.
describe("the legacy Claude home", () => {
  it("test setup points STRONGSUIT_LEGACY_HOME at a temp dir", () => {
    const legacy = process.env.STRONGSUIT_LEGACY_HOME;
    expect(legacy).toBeDefined();
    expect(fs.realpathSync(legacy!).startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
    expect(legacy).not.toBe(process.env.STRONGSUIT_HOME);
  });

  it("reads STRONGSUIT_LEGACY_HOME, never STRONGSUIT_HOME", async () => {
    const saved = process.env.STRONGSUIT_LEGACY_HOME;
    const legacy = outsideDir();
    process.env.STRONGSUIT_LEGACY_HOME = legacy;
    vi.resetModules();
    try {
      const paths = await import("../../src/paths.js");
      expect(paths.CLAUDE_HOME).toBe(legacy);
      expect(paths.STRONGSUIT_DIR).toBe(path.join(legacy, "strongsuit"));
    } finally {
      process.env.STRONGSUIT_LEGACY_HOME = saved;
      vi.resetModules();
    }
  });
});
