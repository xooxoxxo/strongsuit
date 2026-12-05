/**
 * Claude test doubles (plan Task 10): a stubbed `claude` for the probe, a
 * synthetic `HOME` for the inventory, and whether the real `claude` runs.
 * The stub answers only `--version`, `--help`, `plugin validate --help` and
 * `plugin validate <dir>`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { CLAUDE_OPTIONAL_FLAGS, CLAUDE_REQUIRED_FLAGS } from "../../../src/core/adapters/claude/probe.js";
import { runTool, setBinaryResolver, setToolRunner, type ToolResult } from "../../../src/core/adapters/run-tool.js";
import { VERSIONS } from "../../../src/core/adapters/versions.js";

const FAKE_BINARY = "/fake/claude";
const OTHER_FLAGS = ["--add-dir", "--model", "--print", "--bare", "--plugin-url", "--dangerously-skip-permissions", "--no-session-persistence"];

/** `claude --help` text with every known flag except `without`; `--append-system-prompt[-file]` in its bracketed form. */
function helpText(without: readonly string[]): string {
  const has = (f: string) => !without.includes(f);
  const lines = ["Usage: claude [options] [command] [prompt]", "", "Options:"];
  for (const f of [...CLAUDE_REQUIRED_FLAGS, ...CLAUDE_OPTIONAL_FLAGS, ...OTHER_FLAGS]) {
    if (f === "--append-system-prompt-file" || !has(f)) continue;
    lines.push(`  ${f} <value>   does something`);
  }
  lines.push(`  --append-system-prompt <prompt>   Add text to the end of the default`);
  const bracketed = has("--append-system-prompt-file") ? "--append-system-prompt[-file]" : "--append-system-prompt";
  lines.push(`                                    skipped by --bare: ${bracketed}, --system-prompt[-file]`);
  return lines.join("\n") + "\n";
}

/**
 * Stubs the tool runner and the binary lookup with a fake `claude` at
 * `/fake/claude`: `version` (default the checked one), `--help` without
 * `helpWithout`, `plugin validate --help` exiting `validateExit` (default
 * 0), and `plugin validate <dir>` exiting 0, or 1 with `validateErrors`
 * printed to stdout as the real CLI (2.1.337) does, stderr empty. Returns
 * restore.
 */
export function fakeClaude(over: { version?: string; helpWithout?: string[]; validateExit?: number; validateErrors?: string[] } = {}): () => void {
  const version = over.version ?? VERSIONS.find((r) => r.harness === "claude")!.version;
  setBinaryResolver((name) => (name === "claude" ? FAKE_BINARY : undefined));
  setToolRunner((bin, args): ToolResult => {
    if (bin !== FAKE_BINARY) return { status: null, stdout: "", stderr: `fakeClaude: no binary ${bin}` };
    const a = args.join(" ");
    if (a === "--version") return { status: 0, stdout: `${version} (Claude Code)\n`, stderr: "" };
    if (a === "--help") return { status: 0, stdout: helpText(over.helpWithout ?? []), stderr: "" };
    if (a === "plugin validate --help") {
      const status = over.validateExit ?? 0;
      return { status, stdout: status === 0 ? "Usage: claude plugin validate <path>\n" : "", stderr: status === 0 ? "" : "unknown command\n" };
    }
    if (args.length === 3 && args[0] === "plugin" && args[1] === "validate") {
      const errors = over.validateErrors ?? [];
      if (errors.length === 0) return { status: 0, stdout: "✔ Validation passed\n", stderr: "" };
      const n = errors.length;
      const report = [`Validating plugin manifest: ${args[2]}`, "", `✘ Found ${n} error${n === 1 ? "" : "s"}:`, "", ...errors.map((e) => `  ❯ ${e}`), "", "✘ Validation failed", ""];
      return { status: 1, stdout: report.join("\n"), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: `fakeClaude: unexpected args ${a}\n` };
  });
  return () => {
    setToolRunner(null);
    setBinaryResolver(null);
  };
}

/**
 * Writes `files` (paths relative to the home) under a fresh temp dir, points
 * `process.env.HOME` and `USERPROFILE` at it for the current test, and returns its real path.
 * The previous `HOME` is restored and the dir removed when the test finishes.
 */
export function syntheticClaudeHome(files: Record<string, string>): string {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-claude-home-")));
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  // os.homedir() reads HOME, and on Windows USERPROFILE instead.
  const vars = ["HOME", "USERPROFILE"] as const;
  const prev = vars.map((v) => [v, Object.hasOwn(process.env, v), process.env[v]] as const);
  for (const v of vars) process.env[v] = home;
  onTestFinished(() => {
    for (const [v, had, value] of prev) {
      if (had) process.env[v] = value;
      else delete process.env[v];
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

/** Whether the real `claude --version` exits 0, run once with the real runner and a throwaway `HOME`. */
function realClaudeRuns(): boolean {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-claude-check-"));
  try {
    return runTool("claude", ["--version"], { env: { ...process.env, HOME: home } }).status === 0;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

export const claudeRunnable: boolean = realClaudeRuns();

/** test/core/e2e/fake-claude.mjs: the runnable `claude` stand-in (Task 13). */
export const FAKE_CLAUDE_MJS = fileURLToPath(new URL("../e2e/fake-claude.mjs", import.meta.url));
/** test/core/e2e/fixture-server.mjs: the runnable stdio MCP server stand-in (Task 13). */
export const FIXTURE_SERVER_MJS = fileURLToPath(new URL("../e2e/fixture-server.mjs", import.meta.url));

/**
 * Puts `fake-claude.mjs` first on `PATH` as `claude` (a script that runs it
 * with this Node), and points `FAKE_CLAUDE_LOG` and `FIXTURE_MARKERS` at
 * fresh files in a temp dir. `restore()` puts the three variables back; the
 * dir (with the log and markers) is removed when the test finishes.
 */
export function withFakeClaudeOnPath(): { logFile: string; markers: string; restore(): void } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-fake-claude-")));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const sq = (s: string) => `'${s.split("'").join("'\\''")}'`;
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec ${sq(process.execPath)} ${sq(FAKE_CLAUDE_MJS)} "$@"\n`, { mode: 0o755 });
  const logFile = path.join(dir, "claude.log");
  const markers = path.join(dir, "markers.log");
  fs.writeFileSync(logFile, "");
  fs.writeFileSync(markers, "");
  const names = ["FAKE_CLAUDE_LOG", "FIXTURE_MARKERS", "PATH"] as const;
  const prev = names.map((n) => [n, Object.hasOwn(process.env, n), process.env[n]] as const);
  process.env.FAKE_CLAUDE_LOG = logFile;
  process.env.FIXTURE_MARKERS = markers;
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    for (const [n, had, v] of prev) {
      if (had) process.env[n] = v;
      else delete process.env[n];
    }
  };
  onTestFinished(() => {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { logFile, markers, restore };
}
