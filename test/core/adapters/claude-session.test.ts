import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CapabilityTable, SessionContext } from "../../../src/core/adapter.js";
import { CLAUDE_REFUSED_ARGS, CLAUDE_SHORT_VALUE_ALIASES, claudeInvocation, parseClaudeArgs } from "../../../src/core/adapters/claude/args.js";
import { claudeAdapter } from "../../../src/core/adapters/claude/index.js";
import { probeClaude } from "../../../src/core/adapters/claude/probe.js";
import { runTool, setBinaryResolver, setToolRunner } from "../../../src/core/adapters/run-tool.js";
import type { CompileInput } from "../../../src/core/build.js";
import { claudeRunnable, compiledFor, fakeClaude, inputFor, outsideDir, useTempHome, type LayerFixture } from "../helpers.js";

useTempHome();

afterEach(() => {
  setToolRunner(null);
  setBinaryResolver(null);
});

let CLAUDE_CAPS: CapabilityTable;
beforeAll(async () => {
  const restore = fakeClaude();
  try {
    CLAUDE_CAPS = (await probeClaude()).capabilities.interactive;
  } finally {
    restore();
  }
});

const AV = claudeAdapter().adapterVersion;

function claudeInput(layers: Record<string, LayerFixture>, spec: string, over: Parameters<typeof inputFor>[2] = {}): Promise<CompileInput> {
  return inputFor(layers, spec, { adapterVersion: AV, caps: CLAUDE_CAPS, harnessBinary: "/probed/bin/claude", ...over });
}

function ctxOf(over: Partial<SessionContext> = {}): SessionContext {
  return { sessionId: "sess-1", sessionHome: outsideDir(), cwd: outsideDir(), nativeId: "11111111-2222-4333-8444-555555555555", resume: false, ...over };
}

/** Every flag of the table with what the caller typed, and the message it must get (ruling R36). */
const MESSAGES: [string[], string, string][] = [
  [["--mcp-config", "x.json"], "--mcp-config", "--mcp-config is set by the suit; add the server to the suit's mcp instead"],
  [["--strict-mcp-config"], "--strict-mcp-config", "--strict-mcp-config is set by the suit; add the server to the suit's mcp instead"],
  [["--settings", "x.json"], "--settings", "--settings is set by the suit; use the suit's permissions or x-claude instead"],
  [["--settings=x.json"], "--settings", "--settings is set by the suit; use the suit's permissions or x-claude instead"],
  [["--setting-sources", "user"], "--setting-sources", "--setting-sources is set by the suit; use the suit's permissions or x-claude instead"],
  [["--plugin-dir", "d"], "--plugin-dir", "--plugin-dir is set by the suit; add the skill or command to the suit instead"],
  [["--plugin-url", "u"], "--plugin-url", "--plugin-url is set by the suit; add the skill or command to the suit instead"],
  [["--agents", "{}"], "--agents", "--agents is set by the suit; add it to the suit's agents or rules instead"],
  [["--agents={}"], "--agents", "--agents is set by the suit; add it to the suit's agents or rules instead"],
  [["--append-system-prompt-file", "f"], "--append-system-prompt-file", "--append-system-prompt-file is set by the suit; add it to the suit's agents or rules instead"],
  [["--append-system-prompt", "t"], "--append-system-prompt", "--append-system-prompt is set by the suit; add it to the suit's agents or rules instead"],
  [["--system-prompt", "t"], "--system-prompt", "--system-prompt is set by the suit; add it to the suit's agents or rules instead"],
  [["--system-prompt-file", "f"], "--system-prompt-file", "--system-prompt-file is set by the suit; add it to the suit's agents or rules instead"],
  [["--bare"], "--bare", "--bare skips what the suit loads; it can't be combined with a suit"],
  [["--dangerously-skip-permissions"], "--dangerously-skip-permissions", "--dangerously-skip-permissions skips the suit's permissions; change the suit's permissions instead"],
  [["--allow-dangerously-skip-permissions"], "--allow-dangerously-skip-permissions", "--allow-dangerously-skip-permissions skips the suit's permissions; change the suit's permissions instead"],
  [["--allow-dangerously-skip-permissions=true"], "--allow-dangerously-skip-permissions", "--allow-dangerously-skip-permissions skips the suit's permissions; change the suit's permissions instead"],
  [["--permission-mode", "bypassPermissions"], "--permission-mode bypassPermissions", "--permission-mode bypassPermissions skips the suit's permissions; change the suit's permissions instead"],
  [["--permission-mode=bypassPermissions"], "--permission-mode bypassPermissions", "--permission-mode bypassPermissions skips the suit's permissions; change the suit's permissions instead"],
  [["--resume", "abc"], "--resume", "--resume would lose the suit binding; use 'suit resume' instead"],
  [["-r"], "-r", "-r would lose the suit binding; use 'suit resume' instead"],
  [["-r", "abc"], "-r", "-r would lose the suit binding; use 'suit resume' instead"],
  [["-r1d2e3f4a-0000-4000-8000-000000000000"], "-r", "-r would lose the suit binding; use 'suit resume' instead"],
  [["-r=abc"], "-r", "-r would lose the suit binding; use 'suit resume' instead"],
  [["--resume=abc"], "--resume", "--resume would lose the suit binding; use 'suit resume' instead"],
  [["--plugin-dir=d"], "--plugin-dir", "--plugin-dir is set by the suit; add the skill or command to the suit instead"],
  [["--mcp-config", "a.json", "b.json"], "--mcp-config", "--mcp-config is set by the suit; add the server to the suit's mcp instead"],
  [["--continue"], "--continue", "--continue would lose the suit binding; use 'suit resume' instead"],
  [["-c"], "-c", "-c would lose the suit binding; use 'suit resume' instead"],
  [["--session-id", "abc"], "--session-id", "--session-id would lose the suit binding; use 'suit resume' instead"],
  [["--session-id=abc"], "--session-id", "--session-id would lose the suit binding; use 'suit resume' instead"],
  [["--fork-session"], "--fork-session", "--fork-session would lose the suit binding; use 'suit resume' instead"],
  [["--no-session-persistence"], "--no-session-persistence", "--no-session-persistence would lose the suit binding; use 'suit resume' instead"],
];

describe("claude arguments", () => {
  it.each([[["--settings", "x.json"]], [["--settings=x.json"]], [["-c"]], [["--bare"]], [["--plugin-url", "u"]], [["--no-session-persistence"]]])(
    "refuses %j (Review Focus 3)",
    (a) => {
      expect(parseClaudeArgs(a).refused).toHaveLength(1);
    },
  );

  it.each(MESSAGES)("refuses %j as %s, naming what to change (ruling R36)", (args, arg, message) => {
    const p = parseClaudeArgs(["--verbose", ...args]);
    expect(p.refused).toEqual([{ arg, message }]);
    // The refused flag's value never passes through.
    expect(p.kept).toEqual(["--verbose"]);
  });

  it("the table holds exactly the refused flags", () => {
    expect(Object.keys(CLAUDE_REFUSED_ARGS).sort()).toEqual([...new Set(MESSAGES.map((m) => m[1]))].sort());
  });

  it("keeps unknown arguments, the model flag and a prompt, in order; -p is headless", () => {
    expect(parseClaudeArgs(["--frobnicate", "--model", "opus", "-p", "draft this"])).toEqual({ refused: [], kept: ["--frobnicate", "--model", "opus", "-p", "draft this"], headless: true });
    expect(parseClaudeArgs(["--print", "x"]).headless).toBe(true);
    expect(parseClaudeArgs(["hello"])).toEqual({ refused: [], kept: ["hello"], headless: false });
    expect(parseClaudeArgs(["--permission-mode", "plan"])).toEqual({ refused: [], kept: ["--permission-mode", "plan"], headless: false });
    expect(parseClaudeArgs(["--permission-mode"])).toEqual({ refused: [], kept: ["--permission-mode"], headless: false });
  });

  it("a refused flag after -- or inside a short cluster is still refused (fail closed)", () => {
    expect(parseClaudeArgs(["--", "--settings", "x"]).refused.map((r) => r.arg)).toEqual(["--settings"]);
    expect(parseClaudeArgs(["-pc"]).refused.map((r) => r.arg)).toEqual(["-c"]);
    expect(parseClaudeArgs(["-pd", "hi"])).toEqual({ refused: [], kept: ["-pd", "hi"], headless: true });
  });

  it("a short alias with an attached value is read as commander reads it (-r<id>, -pr<id>, -r=<id>)", () => {
    expect(parseClaudeArgs(["-r1d2e3f4a-0000-4000-8000-000000000000", "hi"])).toEqual({ refused: [{ arg: "-r", message: CLAUDE_REFUSED_ARGS["-r"] }], kept: ["hi"], headless: false });
    expect(parseClaudeArgs(["-pr1d2e3f4a-0000"]).refused.map((r) => r.arg)).toEqual(["-r"]);
    expect(parseClaudeArgs(["-r=abc"]).refused.map((r) => r.arg)).toEqual(["-r"]);
    expect(parseClaudeArgs(["-cr"]).refused.map((r) => r.arg)).toEqual(["-c", "-r"]);
    // -d takes a value: the rest of the token is its filter, not more aliases.
    expect(parseClaudeArgs(["-dc"])).toEqual({ refused: [], kept: ["-dc"], headless: false });
    // A kept cluster with -p before a value-taking alias still runs headless.
    expect(parseClaudeArgs(["-pdapi"])).toEqual({ refused: [], kept: ["-pdapi"], headless: true });
    // -n and -w take values too: the letters after them are the value, not aliases.
    expect(parseClaudeArgs(["-nprod"])).toEqual({ refused: [], kept: ["-nprod"], headless: false });
    expect(parseClaudeArgs(["-wc"])).toEqual({ refused: [], kept: ["-wc"], headless: false });
    expect(parseClaudeArgs(["-wfix-c"])).toEqual({ refused: [], kept: ["-wfix-c"], headless: false });
    expect(parseClaudeArgs(["-np"]).headless).toBe(false);
  });

  it("--plugin-dir takes one value: a later positional is kept", () => {
    expect(parseClaudeArgs(["--plugin-dir", "d", "hello"])).toEqual({ refused: [{ arg: "--plugin-dir", message: CLAUDE_REFUSED_ARGS["--plugin-dir"] }], kept: ["hello"], headless: false });
  });

  it.skipIf(!claudeRunnable)("the real claude --help: value-taking short aliases match, and a refused flag's short alias is refused", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-claude-help-"));
    let help: string;
    try {
      const r = runTool("claude", ["--help"], { env: { ...process.env, HOME: home }, timeoutMs: 30_000 });
      expect(r.status).toBe(0);
      help = r.stdout;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
    const valued = new Set<string>();
    const shortOf = new Map<string, string>();
    for (const line of help.split("\n")) {
      const m = /^ {0,4}(-[A-Za-z]), (--[A-Za-z0-9-]+)(?: +([<[])[^>\]]*[>\]])?/.exec(line);
      if (m === null) continue;
      shortOf.set(m[2], m[1]);
      if (m[3] !== undefined) valued.add(m[1]);
    }
    expect(shortOf.size).toBeGreaterThan(0);
    expect([...valued].sort()).toEqual([...CLAUDE_SHORT_VALUE_ALIASES].sort());
    for (const [long, short] of shortOf) {
      if (Object.hasOwn(CLAUDE_REFUSED_ARGS, long)) expect(Object.hasOwn(CLAUDE_REFUSED_ARGS, short), `${short} (${long})`).toBe(true);
    }
  });

  it("a refused message never carries the value (inline settings may hold a secret)", () => {
    const p = parseClaudeArgs(["--settings", '{"env":{"TOKEN":"value-SECRET-1"}}', '--mcp-config={"k":"value-SECRET-2"}']);
    expect(JSON.stringify(p)).not.toContain("SECRET");
  });

  it("the adapter parses with the same rules", () => {
    expect(claudeAdapter().parseArgs(["-c"]).refused).toHaveLength(1);
  });
});

describe("claude invocation", () => {
  it("interactive, resume and headless argv tails; bin is the probed binary", async () => {
    const input = await claudeInput({ s: { yaml: "mcp: {plain: {command: node}}\n", skills: {} } }, "s");
    const compiled = compiledFor(claudeAdapter(), input);
    const id = "11111111-2222-4333-8444-555555555555";

    const interactive = claudeInvocation(compiled, input, ctxOf(), parseClaudeArgs(["--model", "opus"]));
    expect(interactive.bin).toBe("/probed/bin/claude");
    expect(interactive.args).toEqual([...compiled.args, "--model", "opus", "--session-id", id]);

    const resumed = claudeInvocation(compiled, input, ctxOf({ resume: true }), parseClaudeArgs([]));
    expect(resumed.args).toEqual([...compiled.args, "--resume", id]);

    const headless = claudeInvocation(compiled, input, ctxOf(), parseClaudeArgs(["-p", "draft this"]));
    expect(headless.args.slice(compiled.args.length)).toEqual(["-p", "draft this", "--session-id", id]);
    expect(headless.secretFile).toBeUndefined();
  });

  it("env names the session and the suit; cwd is the session's", async () => {
    const input = await claudeInput({ s: { yaml: "", skills: {} } }, "s");
    const compiled = compiledFor(claudeAdapter(), input);
    const ctx = ctxOf({ sessionId: "sess-42" });
    const inv = claudeAdapter().invocation(compiled, input, ctx, parseClaudeArgs([]));
    expect(inv.env).toEqual({ STRONGSUIT_SESSION_ID: "sess-42", STRONGSUIT_SUIT: "s" });
    expect(inv.cwd).toBe(ctx.cwd);
  });

  const SECRET_YAML = [
    "mcp:",
    "  gh: {command: jq, args: [--stdio], env: {GH_TOKEN: '${GH_TOKEN}'}}",
    "  api: {type: http, url: 'https://api.example.test/mcp', headers: {Authorization: 'Bearer ${API_TOKEN}'}}",
    "  plain: {command: node}",
  ].join("\n");

  it("each invocation gets its own secret file path", async () => {
    const input = await claudeInput({ s: { yaml: `${SECRET_YAML}\n`, skills: {} } }, "s");
    const compiled = compiledFor(claudeAdapter(), input);
    const ctx = ctxOf({ resume: true });
    const a = claudeInvocation(compiled, input, ctx, parseClaudeArgs([]));
    const b = claudeInvocation(compiled, input, ctx, parseClaudeArgs([]));
    for (const inv of [a, b]) {
      expect(path.dirname(inv.secretFile!.path)).toBe(ctx.sessionHome);
      expect(path.basename(inv.secretFile!.path)).toMatch(/^claude-mcp-secret\.[0-9a-f]{8}\.json$/);
    }
    expect(a.secretFile!.path).not.toBe(b.secretFile!.path);
    // Nothing is written yet: the launcher writes the file (Task 13).
    expect(fs.readdirSync(ctx.sessionHome)).toEqual([]);
  });

  it("a secret server goes to the session file as a template, never into argv or the artifact (Review Focus 5)", async () => {
    const SECRET = "tok-SECRET-VALUE-9";
    const prev = { API_TOKEN: process.env.API_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
    process.env.API_TOKEN = SECRET;
    process.env.GH_TOKEN = SECRET;
    try {
      const input = await claudeInput({ s: { yaml: `${SECRET_YAML}\n`, skills: {} } }, "s");
      const compiled = compiledFor(claudeAdapter(), input);
      const ctx = ctxOf();
      const inv = claudeInvocation(compiled, input, ctx, parseClaudeArgs(["-p", "hi"]));
      const F = compiled.artifactDir;

      // The second --mcp-config right after the artifact's.
      const at = inv.args.indexOf("--mcp-config");
      expect(inv.args.slice(at, at + 4)).toEqual(["--mcp-config", path.join(F, "mcp.json"), "--mcp-config", inv.secretFile!.path]);
      expect(inv.args.slice(-4)).toEqual(["-p", "hi", "--session-id", ctx.nativeId]);

      expect(inv.secretFile!.json).toEqual({
        mcpServers: {
          api: { type: "http", url: "https://api.example.test/mcp", headers: { Authorization: "Bearer ${API_TOKEN}" } },
          gh: { type: "stdio", command: "/usr/bin/jq", args: ["--stdio"], env: { GH_TOKEN: "${GH_TOKEN}" } },
        },
      });
      // argv and env hold no template and no value; the artifact's mcp.json has only the plain server.
      const argvEnv = JSON.stringify({ args: inv.args, env: inv.env });
      expect(argvEnv).not.toContain("API_TOKEN");
      expect(argvEnv).not.toContain("GH_TOKEN");
      expect(argvEnv).not.toContain(SECRET);
      expect(Object.keys(JSON.parse(fs.readFileSync(path.join(F, "mcp.json"), "utf8")).mcpServers)).toEqual(["plain"]);
      const walk = (d: string): string[] =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.isFile() ? [path.join(d, e.name)] : []));
      for (const f of walk(F)) expect(fs.readFileSync(f, "utf8")).not.toContain(SECRET);
      expect(JSON.stringify(inv.secretFile!.json)).not.toContain(SECRET);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("the rest of the claude adapter", () => {
  it("tiers, model ownership and load profile", () => {
    const a = claudeAdapter();
    expect(a.tiers).toEqual({ fast: "haiku", balanced: "sonnet", reasoning: "opus" });
    for (const m of ["claude-opus-4-1", "haiku", "sonnet", "opus"]) expect(a.ownsModel(m)).toBe(true);
    for (const m of ["gpt-5", "opus-x", "my-claude", "Sonnet"]) expect(a.ownsModel(m)).toBe(false);
    for (const e of ["interactive", "resume", "headless"] as const) {
      expect(a.loadProfile(e)).toEqual({ skillDescCap: 1024, mcpSchemas: "upfront", eagerTools: [], rules: "full", agents: "description", commands: "description" });
    }
  });
});
