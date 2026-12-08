#!/usr/bin/env node
/**
 * A stand-in for the `claude` binary (plan Task 13); never calls a model.
 *
 * - `--version`: `${FAKE_CLAUDE_VERSION ?? "2.1.336"} (Claude Code)`.
 * - `--help`: the option lines of the real 2.1.336 help for every flag the
 *   probe and the argument parser read, minus the long flags named in
 *   `FAKE_CLAUDE_WITHOUT` (a comma list). `--append-system-prompt-file` is
 *   listed only as `--append-system-prompt[-file]` in the `--bare`
 *   description, as the real help does.
 * - `plugin validate --help`: exit 0 (a native validator; ruling R7).
 * - `plugin validate <dir>`: exit 0 when `<dir>/.claude-plugin/plugin.json`
 *   parses; else exit 1 with the errors on stdout, as the real CLI prints
 *   them (ruling R39).
 * - Anything else is a session: every stdio server in every `--mcp-config`
 *   file (merged by name, later files win) is started in this process's cwd
 *   (an entry's `cwd` is ignored, as the real CLI ignores it: ruling R50), sent `initialize`,
 *   given 5 s to answer, and stopped; each `SessionStart` command hook in
 *   `--settings` runs once with `{}` on stdin. Then one JSON line
 *   `{ argv, cwd, env: { STRONGSUIT_SESSION_ID, STRONGSUIT_SUIT }, mcpConfigs:
 *   [{ path, mode, sha256 }] }` is appended to `FAKE_CLAUDE_LOG` (hashes,
 *   never contents), and it exits with `FAKE_CLAUDE_EXIT` (default 0).
 *
 * The flag lists are hard-coded: Node can't import the TypeScript constants
 * (ruling R6); a unit test asserts they equal them.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** = CLAUDE_REQUIRED_FLAGS (src/core/adapters/claude/probe.ts). */
export const REQUIRED_FLAGS = ["--settings", "--mcp-config", "--agents", "--session-id", "--resume"];
/** = CLAUDE_OPTIONAL_FLAGS. */
export const OPTIONAL_FLAGS = ["--plugin-dir", "--strict-mcp-config", "--append-system-prompt-file"];
/** = CLAUDE_SHORT_VALUE_ALIASES (src/core/adapters/claude/args.ts). */
export const SHORT_VALUE_ALIASES = ["-d", "-n", "-r", "-w"];

/** [long flag, its option line in the real help], in the help's order. */
const OPTION_LINES = [
  ["--agents", "  --agents <json-or-file>               JSON object defining custom agents, or"],
  ["--allow-dangerously-skip-permissions", "  --allow-dangerously-skip-permissions  Enable bypassing all permission checks"],
  ["--append-system-prompt", "  --append-system-prompt <prompt>       Add text to the end of the default"],
  ["--bare", "  --bare                                Minimal mode: skip hooks (those defined"],
  ["--continue", "  -c, --continue                        Continue the most recent conversation in"],
  ["--dangerously-skip-permissions", "  --dangerously-skip-permissions        Bypass all permission checks."],
  ["--debug", "  -d, --debug [filter]                  Enable debug mode with optional category"],
  ["--fork-session", "  --fork-session                        When resuming, create a new session ID"],
  ["--help", "  -h, --help                            Display help for command"],
  ["--mcp-config", "  --mcp-config <configs...>             Load MCP servers from JSON files or"],
  ["--model", "  --model <model>                       Model for the current session. Use an"],
  ["--name", "  -n, --name <name>                     Set a display name for this session"],
  ["--no-session-persistence", "  --no-session-persistence              Don't save sessions to disk; they can't"],
  ["--permission-mode", "  --permission-mode <mode>              Permission mode to use for the session"],
  ["--plugin-dir", "  --plugin-dir <path>                   Load a plugin from a directory or .zip"],
  ["--plugin-url", "  --plugin-url <url>                    Fetch a plugin .zip from a URL for this"],
  ["--print", "  -p, --print                           Print response and exit (useful for"],
  ["--resume", "  -r, --resume [value]                  Resume a conversation by session ID or"],
  ["--session-id", "  --session-id <uuid>                   Use a specific session ID for the"],
  ["--setting-sources", "  --setting-sources <sources>           Comma-separated list of setting sources"],
  ["--settings", "  --settings <file-or-json>             Settings file or JSON string to load"],
  ["--strict-mcp-config", "  --strict-mcp-config                   Only use MCP servers from --mcp-config,"],
  ["--system-prompt", "  --system-prompt <prompt>              System prompt to use for the session"],
  ["--verbose", "  --verbose                             Override the verbose setting"],
  ["--version", "  -v, --version                         Output the version number"],
  ["--worktree", "  -w, --worktree [name]                 Create a git worktree for this session"],
];

const PAD = " ".repeat(40);

export function helpText(without) {
  const has = (f) => !without.includes(f);
  const lines = ["Usage: claude [options] [command] [prompt]", "", "Options:"];
  for (const [flag, line] of OPTION_LINES) {
    if (!has(flag)) continue;
    lines.push(line);
    if (flag === "--bare") {
      const append = has("--append-system-prompt-file") ? "--append-system-prompt[-file]" : "--append-system-prompt";
      lines.push(`${PAD}provide context via:`, `${PAD}--system-prompt[-file],`, `${PAD}${append}, --add-dir`, `${PAD}(CLAUDE.md dirs), --mcp-config,`, `${PAD}--settings, --agents, --plugin-dir.`);
    }
  }
  return lines.join("\n") + "\n";
}

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const list = (s) => (s ?? "").split(",").filter((x) => x !== "");

function validate(dir) {
  const manifest = path.join(dir, ".claude-plugin", "plugin.json");
  try {
    JSON.parse(fs.readFileSync(manifest, "utf8"));
    process.stdout.write("✔ Validation passed\n");
    return 0;
  } catch (err) {
    const report = [`Validating plugin manifest: ${manifest}`, "", "✘ Found 1 error:", "", `  ❯ plugin.json: ${err.code === "ENOENT" ? "not found" : "invalid JSON"}`, "", "✘ Validation failed", ""];
    process.stdout.write(report.join("\n"));
    return 1;
  }
}

/** The values of `--name v`, `--name v1 v2 …` (variadic) and `--name=v`. */
function flagValues(argv, name, variadic) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
    else if (a === name) {
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        out.push(argv[++i]);
        if (!variadic) break;
      }
    }
  }
  return out;
}

function readJson(textOrFile) {
  try {
    return JSON.parse(textOrFile.trimStart().startsWith("{") ? textOrFile : fs.readFileSync(textOrFile, "utf8"));
  } catch {
    return undefined;
  }
}

/** Starts one stdio server, sends `initialize`, waits for its reply (5 s at most), and stops it. */
function handshake(entry) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(entry.command, Array.isArray(entry.args) ? entry.args : [], {
        env: { ...process.env, ...(entry.env ?? {}) },
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
      child.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(kill);
        resolve();
      }
    };
    const timer = setTimeout(finish, 5000);
    child.on("error", () => {
      done = true;
      clearTimeout(timer);
      resolve();
    });
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      if (buf.includes('"id":1')) finish();
    });
    child.stdin.on("error", () => {});
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } } }) + "\n");
  });
}

async function session(argv) {
  const mcpConfigs = [];
  const servers = Object.create(null);
  for (const p of flagValues(argv, "--mcp-config", true)) {
    let bytes;
    let mode = null;
    try {
      mode = fs.statSync(p).mode & 0o777;
      bytes = fs.readFileSync(p);
    } catch {
      bytes = Buffer.from(p);
    }
    mcpConfigs.push({ path: p, mode, sha256: sha256(bytes) });
    const doc = readJson(p);
    if (doc && typeof doc.mcpServers === "object" && doc.mcpServers !== null) Object.assign(servers, doc.mcpServers);
  }
  for (const entry of Object.values(servers)) {
    if (entry && typeof entry.command === "string" && (entry.type === undefined || entry.type === "stdio")) await handshake(entry);
  }

  for (const s of flagValues(argv, "--settings", false)) {
    const groups = readJson(s)?.hooks?.SessionStart;
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        if (h?.type === "command" && typeof h.command === "string") {
          spawnSync("sh", ["-c", h.command], { input: "{}", stdio: ["pipe", "ignore", "ignore"], timeout: 5000, killSignal: "SIGKILL" });
        }
      }
    }
  }

  if (process.env.FAKE_CLAUDE_LOG) {
    const env = { STRONGSUIT_SESSION_ID: process.env.STRONGSUIT_SESSION_ID, STRONGSUIT_SUIT: process.env.STRONGSUIT_SUIT };
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, cwd: process.cwd(), env, mcpConfigs }) + "\n");
  }
  return Number(process.env.FAKE_CLAUDE_EXIT ?? 0);
}

async function main(argv) {
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? "2.1.336"} (Claude Code)\n`);
    return 0;
  }
  if (argv.length === 1 && argv[0] === "--help") {
    process.stdout.write(helpText(list(process.env.FAKE_CLAUDE_WITHOUT)));
    return 0;
  }
  if (argv[0] === "plugin" && argv[1] === "validate") {
    if (argv[2] === "--help") {
      process.stdout.write("Usage: claude plugin validate [options] <path>\n");
      return 0;
    }
    return argv.length === 3 ? validate(argv[2]) : 1;
  }
  return session(argv);
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fs.realpathSync(self)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
