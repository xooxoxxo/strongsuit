import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import type { AmbientInventory, AmbientItem, CapabilityTable } from "../../../src/core/adapter.js";
import { CLAUDE_EVENTS } from "../../../src/core/adapters/claude/events.js";
import { pluginName, validateClaude, validatorMessages } from "../../../src/core/adapters/claude/compile.js";
import { claudeAdapter } from "../../../src/core/adapters/claude/index.js";
import { probeClaude } from "../../../src/core/adapters/claude/probe.js";
import { resolveBinary, setBinaryResolver, setToolRunner } from "../../../src/core/adapters/run-tool.js";
import { compileInputHash, type CompileInput } from "../../../src/core/build.js";
import { digestOf } from "../../../src/core/hash.js";
import { strongsuitHome } from "../../../src/core/home.js";
import { classifySupport } from "../../../src/core/support.js";
import {
  builtFrom,
  claudeRunnable,
  compiledFor,
  enterTempHome,
  fakeClaude,
  inputFor,
  inputOf,
  makeWritableRecursive,
  outsideDir,
  syntheticClaudeHome,
  treeOf,
  useTempHome,
  writeLibraryFile,
  type LayerFixture,
} from "../helpers.js";

useTempHome();

afterEach(() => {
  setToolRunner(null);
  setBinaryResolver(null);
});

/** The table the probe builds from a stubbed `claude` (every flag unless `without`). */
async function claudeCaps(without: string[] = []): Promise<CapabilityTable> {
  const restore = fakeClaude({ helpWithout: without });
  try {
    return (await probeClaude()).capabilities.interactive;
  } finally {
    restore();
  }
}

let CLAUDE_CAPS: CapabilityTable;
beforeAll(async () => {
  CLAUDE_CAPS = await claudeCaps();
});

const AV = claudeAdapter().adapterVersion;

/** `inputFor` with the Claude adapter's version (compile checks it) and `over`. */
function claudeInput(layers: Record<string, LayerFixture>, spec: string, over: Parameters<typeof inputFor>[2] = {}): Promise<CompileInput> {
  return inputFor(layers, spec, { adapterVersion: AV, ...over });
}

const EMPTY: AmbientInventory = { items: [], hash: digestOf([]) };

function inventory(items: AmbientItem[]): AmbientInventory {
  return { items, hash: digestOf(items) };
}

/** Library components the golden suit uses besides its skill. */
function writeGoldenLibrary(): void {
  writeLibraryFile("commands", "deploy", { "deploy.md": "---\ndescription: Deploy it\n---\nRun the deploy.\n" });
  writeLibraryFile("agents", "reviewer", {
    "reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\ntools: Read, Grep\nmodel: sonnet\n---\nYou review diffs.\n",
  });
  writeLibraryFile("rules", "style", { "a.md": "Use short sentences.\n", "b.md": "No emojis.", "notes.txt": "not a rule\n" });
}

const GOLDEN_YAML = [
  "commands: [deploy]",
  "agents: [reviewer]",
  "rules: [style]",
  "mcp:",
  "  files: {command: node, args: [--stdio]}",
  "  docs: {type: http, url: 'https://docs.example.test/mcp'}",
  "hooks:",
  "  - {event: pre_tool_use, matcher: Bash, command: 'jq .', timeout: 5}",
  "permissions: {shell: prompt, tool_deny: [WebFetch]}",
  "x-claude:",
  "  plugins: [helper@market]",
  "  hooks:",
  "    Notification: [{hooks: [{type: command, command: 'jq -r .message'}]}]",
  "    Stop: [{matcher: '', hooks: [{type: prompt, prompt: 'Check the work is done.'}]}]",
].join("\n");

const ALPHA = "---\nname: alpha\ndescription: Alpha skill\n---\nDo alpha.\n";
const GOLDEN: Record<string, LayerFixture> = { g: { yaml: `skills: [alpha]\n${GOLDEN_YAML}\n`, skills: { alpha: ALPHA } } };
const GOLDEN_PLUS_ONE_SKILL: Record<string, LayerFixture> = {
  g: { yaml: `skills: [alpha, beta]\n${GOLDEN_YAML}\n`, skills: { alpha: ALPHA, beta: "---\nname: beta\ndescription: Beta\n---\nB\n" } },
};

/** Runs `fn` under a fresh temp strongsuit home and cache, then puts the test's own back. */
async function inFreshHome<T>(fn: () => Promise<T>): Promise<T> {
  const h = enterTempHome();
  try {
    return await fn();
  } finally {
    h.restore();
  }
}

function freshCache(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-cache2-"));
  onTestFinished(() => {
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** `args` with the artifact dir as `<A>`, and the paths under it with `/` whatever the platform. */
function normalizedArgs(args: string[], artifactDir: string): string[] {
  return args.map((a) => (a.startsWith(artifactDir) ? `<A>${a.slice(artifactDir.length).split(path.sep).join("/")}` : a));
}

function readJson(dir: string, rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8")) as Record<string, unknown>;
}

/** A writable copy of a compiled artifact dir (published ones are read-only). */
function copyOf(dir: string): string {
  const to = path.join(outsideDir(), "artifact");
  fs.cpSync(dir, to, { recursive: true, verbatimSymlinks: true });
  makeWritableRecursive(to);
  return to;
}

describe("claude compile", () => {
  it("golden: the whole artifact and the final args, identical across independent builds, with a changed-input control", async () => {
    writeGoldenLibrary();
    // The guard home is given, so the artifact is the same on Windows (whose default is none, R35).
    const a = compiledFor(claudeAdapter(), await claudeInput(GOLDEN, "g", { caps: CLAUDE_CAPS, guardHome: strongsuitHome() }));
    const treeA = treeOf(a.artifactDir);
    // Independent: another home (so another input hash and guard path) and another cache.
    const treeB = await inFreshHome(async () => {
      writeGoldenLibrary();
      const b = compiledFor(claudeAdapter(), await claudeInput(GOLDEN, "g", { caps: CLAUDE_CAPS, guardHome: strongsuitHome() }), { cache: freshCache() });
      expect(b.artifactDir).not.toBe(a.artifactDir);
      return treeOf(b.artifactDir);
    });
    expect(treeA).toEqual(treeB);
    expect(treeA).toMatchSnapshot();
    expect(normalizedArgs(a.args, a.artifactDir)).toEqual([
      "--plugin-dir",
      "<A>/plugin",
      "--settings",
      "<A>/settings.json",
      "--mcp-config",
      "<A>/mcp.json",
      "--agents",
      JSON.stringify(readJson(a.artifactDir, "agents.json")),
      "--strict-mcp-config",
      "--append-system-prompt-file",
      "<A>/rules.md",
    ]);
    const treeC = await inFreshHome(async () => {
      writeGoldenLibrary();
      return treeOf(compiledFor(claudeAdapter(), await claudeInput(GOLDEN_PLUS_ONE_SKILL, "g", { caps: CLAUDE_CAPS, guardHome: strongsuitHome() })).artifactDir);
    });
    expect(treeC).not.toEqual(treeA);
    expect(Object.keys(treeC).filter((k) => !(k in treeA))).toEqual(["plugin/skills/beta", "skills/beta/SKILL.md"]);
  });

  it("golden: the readable files say what the suit holds", async () => {
    writeGoldenLibrary();
    const input = await claudeInput(GOLDEN, "g", { caps: CLAUDE_CAPS, model: "opus" });
    const r = compiledFor(claudeAdapter(), input);
    const F = r.artifactDir;
    expect(readJson(F, "plugin/.claude-plugin/plugin.json")).toEqual({
      name: "suit-g",
      version: `0.0.0-${input.suit.hash.slice(0, 8)}`,
      description: "strongsuit suit g",
    });
    expect(fs.readlinkSync(path.join(F, "plugin/skills/alpha"))).toBe(path.join("..", "..", "skills", "alpha"));
    expect(fs.readlinkSync(path.join(F, "plugin/commands/deploy"))).toBe(path.join("..", "..", "commands", "deploy"));
    expect(fs.readFileSync(path.join(F, "plugin/skills/alpha/SKILL.md"), "utf8")).toBe(ALPHA);
    expect(readJson(F, "agents.json")).toEqual({ reviewer: { description: "Reviews diffs", prompt: "You review diffs.\n", tools: ["Read", "Grep"], model: "sonnet" } });
    expect(readJson(F, "mcp.json")).toEqual({
      mcpServers: {
        files: { type: "stdio", command: "/usr/bin/node", args: ["--stdio"] },
        docs: { type: "http", url: "https://docs.example.test/mcp" },
      },
    });
    const rules = fs.readFileSync(path.join(F, "rules.md"), "utf8");
    expect(rules.startsWith("Use short sentences.\n\nNo emojis.\n\n<!-- strongsuit notice -->\n")).toBe(true);
    expect(rules).not.toContain("not a rule");
    const settings = readJson(F, "settings.json");
    expect(Object.keys(settings)).toEqual(["enabledPlugins", "hooks", "permissions"]);
    expect(settings.enabledPlugins).toEqual({ "helper@market": true });
    expect(settings.hooks).toEqual({
      [CLAUDE_EVENTS.pre_tool_use]: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/bin/jq .", timeout: 5 }] }],
      Notification: [{ hooks: [{ type: "command", command: "/usr/bin/jq -r .message" }] }],
      Stop: [{ matcher: "", hooks: [{ type: "prompt", prompt: "Check the work is done." }] }],
    });
    expect(r.args.slice(-2)).toEqual(["--model", "opus"]);
  });

  it("CLAUDE_EVENTS maps the six portable events", () => {
    expect(CLAUDE_EVENTS).toEqual({
      session_start: "SessionStart",
      prompt_submit: "UserPromptSubmit",
      pre_tool_use: "PreToolUse",
      post_tool_use: "PostToolUse",
      stop: "Stop",
      session_end: "SessionEnd",
    });
    expect(pluginName("a+B c")).toBe("suit-a-b-c");
  });

  it("without the strict flag in caps, the args never carry it (Review Focus 1)", async () => {
    const caps = await claudeCaps(["--strict-mcp-config"]);
    expect(caps.hide.strictMcp).toBe(false);
    const suit = await builtFrom({ s: { yaml: "mcp: {files: {command: node}}\n", skills: {} } }, "s");
    const r = compiledFor(claudeAdapter(), inputOf(suit, { adapterVersion: AV, caps }));
    expect(r.args).not.toContain("--strict-mcp-config");
    // A table that claims the mechanism but lacks the flag: still never emitted.
    const odd = inputOf(suit, { adapterVersion: AV, caps: { ...caps, hide: { ...caps.hide, strictMcp: true } } });
    expect(compiledFor(claudeAdapter(), odd).args).not.toContain("--strict-mcp-config");
    // No skills or commands: no plugin dir.
    expect(r.args).not.toContain("--plugin-dir");
    expect(fs.existsSync(path.join(r.artifactDir, "plugin"))).toBe(false);
  });

  it("a missing required flag refuses to compile (restrictions fail closed)", async () => {
    const caps = { ...CLAUDE_CAPS, flags: CLAUDE_CAPS.flags.filter((f) => f !== "--settings") };
    const input = await claudeInput({ s: { yaml: "", skills: {} } }, "s", { caps });
    expect(() => compiledFor(claudeAdapter(), input)).toThrow(/--settings/);
  });

  it("ambient skills and plugins are hidden by name, never the suit's own", async () => {
    const ambient = inventory([
      { surface: "skills", name: "theirs", source: "~/.claude/skills", executable: false, hideable: true, builtin: false, hideBy: "skillOverrides" },
      { surface: "skills", name: "mine", source: "~/.claude/skills", executable: false, hideable: true, builtin: false, hideBy: "skillOverrides" },
      { surface: "skills", name: "plugin:other@mkt", source: "~/.claude/settings.json", executable: true, hideable: true, builtin: false, hideBy: "enabledPlugins:other@mkt" },
      { surface: "mcp", name: "gh", source: "~/.claude.json", executable: true, hideable: true, builtin: false, hideBy: "strictMcp" },
    ]);
    const layers = (inherit: boolean): Record<string, LayerFixture> => ({
      [inherit ? "i" : "s"]: { yaml: `${inherit ? "inherit: ambient\n" : ""}skills: [mine]\nx-claude: {plugins: [own@mkt, {ref: 'obj@mkt', marketplace: 'https://m.example.test'}]}\n`, skills: { mine: "---\nname: mine\ndescription: m\n---\n" } },
    });

    const suit = await builtFrom(layers(false), "s");
    const r = compiledFor(claudeAdapter(), inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS, ambient }));
    const settings = readJson(r.artifactDir, "settings.json");
    // Only the home guard makes permissions here, and Windows has none (R35).
    expect(Object.keys(settings)).toEqual(["skillOverrides", "enabledPlugins", ...(process.platform === "win32" ? [] : ["permissions"])]);
    // The ambient `mine` is hidden by its name; the suit's `mine` loads namespaced from the plugin.
    expect(settings.skillOverrides).toEqual({ theirs: "off", mine: "off" });
    expect(fs.existsSync(path.join(r.artifactDir, "plugin", "skills", "mine", "SKILL.md"))).toBe(true);
    expect(settings.enabledPlugins).toEqual({ "other@mkt": false, "own@mkt": true, "obj@mkt": true });
    expect(r.args).toContain("--strict-mcp-config");

    // A mechanism the probe didn't find hides nothing.
    const noHide = { ...CLAUDE_CAPS, hide: { ...CLAUDE_CAPS.hide, skillOverrides: false, enabledPlugins: false } };
    const n = readJson(compiledFor(claudeAdapter(), inputOf(suit, { adapterVersion: AV, caps: noHide, ambient })).artifactDir, "settings.json");
    expect(n.skillOverrides).toBeUndefined();
    expect(n.enabledPlugins).toEqual({ "own@mkt": true, "obj@mkt": true });

    // inherit: ambient hides nothing at all.
    const i = compiledFor(claudeAdapter(), await claudeInput(layers(true), "i", { caps: CLAUDE_CAPS, ambient }));
    const is = readJson(i.artifactDir, "settings.json");
    expect(is.skillOverrides).toBeUndefined();
    expect(is.enabledPlugins).toEqual({ "own@mkt": true, "obj@mkt": true });
    expect(i.args).not.toContain("--strict-mcp-config");
  });

  it("shell, read-only, tool_deny and x-claude.permissions map to settings; the home guard (and the sessions Read deny, R52) is always there, except on Windows", async () => {
    const yaml = "permissions: {shell: prompt, filesystem: read-only, tool_deny: [WebFetch]}\nx-claude: {permissions: {deny: ['Read(./.env)']}}\n";
    const r = compiledFor(claudeAdapter(), await claudeInput({ p: { yaml, skills: {} } }, "p", { caps: CLAUDE_CAPS }));
    const home = strongsuitHome();
    // R35: no guard on Windows (its home isn't a `/` path the rule can name).
    const win = process.platform === "win32";
    expect(home.startsWith("/")).toBe(!win);
    const guard = win ? [] : [`Edit(/${home}/**)`, `Write(/${home}/**)`, `Read(/${home}/sessions/**)`];
    expect(readJson(r.artifactDir, "settings.json").permissions).toEqual({
      ask: ["Bash"],
      deny: ["Edit", "Write", "NotebookEdit", "WebFetch", "Read(./.env)", ...guard],
    });

    const allow = await claudeInput({ q: { yaml: "permissions: {shell: allow}\nx-claude: {permissions: {allow: ['Read'], ask: ['WebSearch']}}\n", skills: {} } }, "q", { caps: CLAUDE_CAPS });
    expect(readJson(compiledFor(claudeAdapter(), allow).artifactDir, "settings.json").permissions).toEqual({
      allow: ["Bash", "Read"],
      ask: ["WebSearch"],
      ...(win ? {} : { deny: guard }),
    });

    const deny = await claudeInput({ d: { yaml: "permissions: {shell: deny}\n", skills: {} } }, "d", { caps: CLAUDE_CAPS });
    expect(readJson(compiledFor(claudeAdapter(), deny).artifactDir, "settings.json").permissions).toEqual({
      deny: ["Bash", ...guard],
    });
  });

  it("the guard home is part of the input and its hash; an empty one (Windows) leaves the guard out", async () => {
    const suit = await builtFrom({ p: { yaml: "", skills: {} } }, "p");
    const here = inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS });
    expect(here.guardHome).toBe(process.platform === "win32" ? "" : strongsuitHome());
    const win = inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS, guardHome: "" });
    const guarded = inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS, guardHome: "/some/home" });
    expect(win.hash).not.toBe(guarded.hash);
    // The default is the empty one on Windows, the strongsuit home elsewhere.
    expect(here.hash).toBe(process.platform === "win32" ? win.hash : inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS, guardHome: strongsuitHome() }).hash);
    expect(readJson(compiledFor(claudeAdapter(), win).artifactDir, "settings.json")).toEqual({});
    expect(readJson(compiledFor(claudeAdapter(), guarded).artifactDir, "settings.json")).toEqual({
      permissions: { deny: ["Edit(//some/home/**)", "Write(//some/home/**)", "Read(//some/home/sessions/**)"] },
    });
  });

  it("an unsupported x-claude.permissions key is a loss before launch", async () => {
    const suit = await builtFrom({ p: { yaml: "x-claude: {permissions: {defaultMode: plan, deny: [Bash], allow: 'Read'}}\n", skills: {} } }, "p");
    const a = claudeAdapter().assess({ suit, caps: CLAUDE_CAPS, ambient: EMPTY, args: [], cwd: outsideDir() });
    expect(a.losses).toContainEqual({ code: "permission-unenforced", message: "x-claude.permissions.defaultMode isn't supported", waivable: false });
    expect(a.losses).toContainEqual({ code: "permission-unenforced", message: "x-claude.permissions.allow must be a list of strings", waivable: false });
    const support = classifySupport(a, suit, "claude", {});
    expect(support.blocked.map((f) => f.message)).toContain("x-claude.permissions.defaultMode isn't supported");
    expect(support.lossDigest).toBeNull();

    const ok = await builtFrom({ q: { yaml: "x-claude: {permissions: {deny: [Bash], ask: [], allow: [Read]}}\n", skills: {} } }, "q");
    expect(claudeAdapter().assess({ suit: ok, caps: CLAUDE_CAPS, ambient: EMPTY, args: [], cwd: outsideDir() }).losses).toEqual([]);
  });

  it("a stdio server's cwd is a waivable loss (R50), shown under ~ when in the home, and compile leaves cwd out of mcp.json", async () => {
    const home = syntheticClaudeHome({ "proj/.keep": "" });
    const out = outsideDir();
    const yaml = `mcp: {inhome: {command: node, cwd: '${path.join(home, "proj")}'}, outside: {command: node, cwd: '${out}'}, plain: {command: node}}\n`;
    const suit = await builtFrom({ c: { yaml, skills: {} } }, "c");
    const a = claudeAdapter().assess({ suit, caps: CLAUDE_CAPS, ambient: EMPTY, args: [], cwd: outsideDir(), version: "2.1.337" });
    expect(a.losses).toEqual([
      { code: "other", message: "claude 2.1.337 starts MCP server 'inhome' in the session directory, not ~/proj", waivable: true },
      { code: "other", message: `claude 2.1.337 starts MCP server 'outside' in the session directory, not ${out}`, waivable: true },
    ]);
    // Waivable: blocked without consent, degraded with the digest.
    const support = classifySupport(a, suit, "claude", {});
    expect(support.blocked.map((f) => f.message)).toEqual(a.losses.map((l) => l.message));
    expect(support.lossDigest).toMatch(/^[0-9a-f]{64}$/);
    const consented = classifySupport(a, suit, "claude", { degradedConsent: support.lossDigest! });
    expect(consented.blocked).toEqual([]);
    expect(consented.degraded.map((f) => f.message)).toEqual(a.losses.map((l) => l.message));

    const r = compiledFor(claudeAdapter(), inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS }));
    const servers = readJson(r.artifactDir, "mcp.json").mcpServers as Record<string, Record<string, unknown>>;
    expect(Object.keys(servers).sort()).toEqual(["inhome", "outside", "plain"]);
    for (const e of Object.values(servers)) expect(e).not.toHaveProperty("cwd");
  });

  it.skipIf(process.platform === "win32")("the cwd in the loss is escaped", async () => {
    const odd = path.join(outsideDir(), "a\u001b[31mb");
    fs.mkdirSync(odd);
    const suit = await builtFrom({ e: { yaml: `mcp: {srv: {command: node, cwd: ${JSON.stringify(odd)}}}\n`, skills: {} } }, "e");
    const [loss] = claudeAdapter().assess({ suit, caps: CLAUDE_CAPS, ambient: EMPTY, args: [], cwd: outsideDir() }).losses;
    expect(loss.message).not.toContain("\u001b");
    expect(loss.message).toMatch(/^claude starts MCP server 'srv' in the session directory, not \/.*a.*\[31mb$/);
  });

  it("a ws server is skipped at assessment and never reaches mcp.json", async () => {
    const yaml = "mcp: {sock: {type: ws, url: 'wss://s.example.test'}, files: {command: node}}\n";
    const suit = await builtFrom({ w: { yaml, skills: {} } }, "w");
    const a = claudeAdapter().assess({ suit, caps: CLAUDE_CAPS, ambient: EMPTY, args: [], cwd: outsideDir() });
    expect(a.skipped).toContainEqual({ key: "mcp:sock", reason: "ws transport isn't supported on claude" });
    // Even when compile is handed it, it is left out with a note.
    const r = compiledFor(claudeAdapter(), inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS }));
    expect(Object.keys((readJson(r.artifactDir, "mcp.json").mcpServers as object) ?? {})).toEqual(["files"]);
    expect(r.notes).toContainEqual({ level: "warn", code: "skipped", message: "mcp:sock: ws transport isn't supported on claude" });
  });

  it("a server with a secret reference is not in mcp.json; its bound template is noted", async () => {
    const yaml = [
      "mcp:",
      "  gh: {command: jq, args: [--stdio], env: {GH_TOKEN: '${GH_TOKEN}', MODE: plain}}",
      "  api: {type: http, url: 'https://api.example.test/mcp', headers: {Authorization: 'Bearer ${keychain:api}'}}",
      "  hosted: {type: sse, url: '${HOSTED_URL}'}",
      "  plain: {command: node}",
    ].join("\n");
    const input = await claudeInput({ s: { yaml: `${yaml}\n`, skills: {} } }, "s", { caps: CLAUDE_CAPS });
    const r = compiledFor(claudeAdapter(), input);
    expect(readJson(r.artifactDir, "mcp.json")).toEqual({ mcpServers: { plain: { type: "stdio", command: "/usr/bin/node", args: [] } } });
    expect(r.notes.filter((n) => n.code === "secret-server")).toEqual([
      { level: "info", code: "secret-server", message: "api" },
      { level: "info", code: "secret-server", message: "gh" },
      { level: "info", code: "secret-server", message: "hosted" },
    ]);
    expect(readJson(r.artifactDir, "secret-templates.json")).toEqual({
      gh: { type: "stdio", command: "/usr/bin/jq", args: ["--stdio"], env: { GH_TOKEN: "${GH_TOKEN}", MODE: "plain" } },
      api: { type: "http", url: "https://api.example.test/mcp", headers: { Authorization: "Bearer ${keychain:api}" } },
      hosted: { type: "sse", url: "${HOSTED_URL}" },
    });
    // No server with a secret: no template file.
    const none = compiledFor(claudeAdapter(), await claudeInput({ t: { yaml: "mcp: {plain: {command: node}}\n", skills: {} } }, "t", { caps: CLAUDE_CAPS }));
    expect(fs.existsSync(path.join(none.artifactDir, "secret-templates.json"))).toBe(false);
  });

  it("an agent with no description is skipped with a note", async () => {
    writeLibraryFile("agents", "mute", { "mute.md": "---\nname: mute\n---\nNo description.\n" });
    writeLibraryFile("agents", "plain", { "AGENT.md": "---\ndescription: Plain\ntools: [Read]\n---\nBody\n" });
    const r = compiledFor(claudeAdapter(), await claudeInput({ s: { yaml: "agents: [mute, plain]\n", skills: {} } }, "s", { caps: CLAUDE_CAPS }));
    expect(readJson(r.artifactDir, "agents.json")).toEqual({ plain: { description: "Plain", prompt: "Body\n", tools: ["Read"] } });
    expect(r.notes).toContainEqual({ level: "warn", code: "skipped", message: "agents:mute: no description in its frontmatter" });
  });

  it("JSON round-trips names with quotes, newlines and non-ASCII (Review Focus 2)", async () => {
    const odd = ["it's \"quoted\"", "line\nbreak", "naïve ✓ 日本", "$HOME and $(x)", "back\\slash", "tab\there"];
    writeLibraryFile("agents", "odd", { "odd.md": `---\ndescription: ${JSON.stringify(odd.join(" | "))}\n---\n${odd.join("\n")}\n` });
    const yaml = [
      "agents: [odd]",
      "mcp:",
      `  weird: {command: node, args: ${JSON.stringify(odd)}, env: {ODD: ${JSON.stringify(odd.join(""))}}}`,
      "hooks:",
      `  - {event: stop, matcher: ${JSON.stringify("a\"b")}, command: ${JSON.stringify("jq '.a' \"x\" ✓")}}`,
    ].join("\n");
    const input = await claudeInput({ s: { yaml: `${yaml}\n`, skills: {} } }, "s", { caps: CLAUDE_CAPS });
    const r = compiledFor(claudeAdapter(), input);
    const mcp = readJson(r.artifactDir, "mcp.json") as { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> };
    expect(mcp.mcpServers.weird.args).toEqual(odd);
    expect(mcp.mcpServers.weird.env).toEqual({ ODD: odd.join("") });
    const agents = readJson(r.artifactDir, "agents.json") as Record<string, { description: string; prompt: string }>;
    expect(agents.odd.description).toBe(odd.join(" | "));
    expect(agents.odd.prompt).toBe(`${odd.join("\n")}\n`);
    const hooks = readJson(r.artifactDir, "settings.json").hooks as Record<string, { matcher: string; hooks: { command: string }[] }[]>;
    expect(hooks.Stop[0].matcher).toBe("a\"b");
    expect(hooks.Stop[0].hooks[0].command).toBe(input.launch[`hook:${input.suit.resolved.hookOrigins[0].id}`].command);
    expect(hooks.Stop[0].hooks[0].command).toContain("\"x\" ✓");
  });

  it("validation rejects an unknown native event and a flag missing from caps", async () => {
    const restore = fakeClaude();
    onTestFinished(restore);
    writeGoldenLibrary();
    const input = await claudeInput(GOLDEN, "g", { caps: CLAUDE_CAPS, harnessBinary: resolveBinary("claude")! });
    const r = compiledFor(claudeAdapter(), input);
    const out = { args: r.args, env: r.env, notes: r.notes };
    expect(await validateClaude(r.artifactDir, out, input)).toEqual({ kind: "native", ok: true, messages: [] });
    expect(await claudeAdapter().validate(r.artifactDir, out, input)).toEqual({ kind: "native", ok: true, messages: [] });

    const bad = copyOf(r.artifactDir);
    const settings = readJson(bad, "settings.json");
    (settings.hooks as Record<string, unknown>).Bogus = [{ hooks: [{ type: "command", command: "true" }] }];
    (settings.hooks as Record<string, unknown[]>).Stop.push({ hooks: [{ type: "http", url: "https://x.example.test" }] });
    settings.theme = "dark";
    fs.writeFileSync(path.join(bad, "settings.json"), JSON.stringify(settings));
    const v = await validateClaude(bad, { ...out, args: [...out.args, "--frobnicate"] }, input);
    expect(v.ok).toBe(false);
    expect(v.messages).toEqual(
      expect.arrayContaining([
        "settings.json: 'Bogus' isn't a Claude hook event on 2.1.336",
        "settings.json: hooks.Stop[1].hooks[0]: type 'http' isn't command, prompt or agent",
        "settings.json: unknown key 'theme'",
        "--frobnicate isn't a flag this claude lists",
      ]),
    );

    // mcp.json and agents.json are checked too.
    fs.writeFileSync(path.join(bad, "mcp.json"), JSON.stringify({ mcpServers: { x: { type: "ws", url: "wss://x" } } }));
    fs.writeFileSync(path.join(bad, "agents.json"), JSON.stringify({ a: { prompt: "p" } }));
    const v2 = await validateClaude(bad, out, input);
    expect(v2.messages).toEqual(
      expect.arrayContaining(["mcp.json: mcpServers.x: type 'ws' isn't stdio, http or sse", "agents.json: a: 'description' must be a non-empty string"]),
    );
  });

  it("the native validator's error lines (printed to stdout) become the messages; with the probe's schema-probe kind it isn't run", async () => {
    writeGoldenLibrary();
    let restore = fakeClaude({ validateErrors: ["plugin.json: bad name", "", "skills/x: missing SKILL.md"] });
    const input = await claudeInput(GOLDEN, "g", { caps: CLAUDE_CAPS, harnessBinary: resolveBinary("claude")! });
    const r = compiledFor(claudeAdapter(), input);
    const out = { args: r.args, env: r.env, notes: r.notes };
    expect(await validateClaude(r.artifactDir, out, input)).toEqual({ kind: "native", ok: false, messages: ["plugin.json: bad name", "skills/x: missing SKILL.md"] });
    restore();

    restore = fakeClaude({ validateExit: 1, validateErrors: ["never run"] });
    onTestFinished(restore);
    expect(await validateClaude(r.artifactDir, out, { ...input, validator: "schema-probe" })).toEqual({ kind: "schema-probe", ok: true, messages: [] });
  });

  it("validatorMessages: stderr first, else the error items of the stdout report, never the directory checks", () => {
    const report = [
      "Validating plugin manifest: <dir>/.claude-plugin/plugin.json",
      "",
      "✘ Found 1 error:",
      "",
      "  ❯ name: Plugin name cannot contain spaces. Use kebab-case (e.g., \"my-plugin\")",
      "",
      "Plugin directory checks for <dir>.",
      "",
      "✘ Found 2 problems the plugin directory refuses a submission for:",
      "",
      "  ❯ README.md: README missing (README_MISSING).",
      "    Fix: Add a README.md.",
      "  ❯ LICENSE: License missing (LICENSE_MISSING).",
      "",
      "⚠ Found 1 plugin directory warning:",
      "",
      "  ❯ .claude-plugin/plugin.json icon: No icon (ICON_MISSING).",
      "",
      "✘ Validation failed",
    ].join("\n");
    expect(validatorMessages(report, "")).toEqual(["name: Plugin name cannot contain spaces. Use kebab-case (e.g., \"my-plugin\")"]);
    expect(validatorMessages(report, "boom\n\n")).toEqual(["boom"]);
    expect(validatorMessages("  ❯ a\n  ❯ b\n", "")).toEqual(["a", "b"]);
    expect(validatorMessages("something odd\n", "")).toEqual(["something odd"]);
  });

  it("a hook that should run but has no launch entry refuses to compile; an off one is left out", async () => {
    const yaml = [
      "hooks:",
      "  - {event: stop, command: 'jq .'}",
      "x-claude:",
      "  hooks:",
      "    Notification: [{hooks: [{type: command, command: 'jq -r .m'}, {type: prompt, prompt: 'p'}]}]",
    ].join("\n");
    const suit = await builtFrom({ h: { yaml: `${yaml}\n`, skills: {} } }, "h");
    const base = inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS });
    const hookKey = `hook:${suit.resolved.hookOrigins[0].id}`;
    const item = `xhook:claude:${suit.resolved.xHookIds.claude![0]}`;
    expect(Object.keys(base.launch).sort()).toEqual([hookKey, `${item}:0`].sort());
    const without = (key: string): CompileInput => {
      const launch = { ...base.launch };
      delete launch[key];
      const { hash: _hash, ...rest } = { ...base, launch };
      return { ...rest, hash: compileInputHash(rest) };
    };
    expect(() => compiledFor(claudeAdapter(), without(hookKey))).toThrow(`claude compile: ${hookKey} has no launch entry`);
    expect(() => compiledFor(claudeAdapter(), without(`${item}:0`))).toThrow(`claude compile: ${item}:0 has no launch entry`);

    const hooksWith = (skipped: string[]): unknown =>
      readJson(compiledFor(claudeAdapter(), inputOf(suit, { adapterVersion: AV, caps: CLAUDE_CAPS, skipped: skipped.map((key) => ({ key, reason: "off" })) })).artifactDir, "settings.json").hooks;
    const stop = [{ hooks: [{ type: "command", command: "/usr/bin/jq ." }] }];
    expect(hooksWith([])).toEqual({ Stop: stop, Notification: [{ hooks: [{ type: "command", command: "/usr/bin/jq -r .m" }, { type: "prompt", prompt: "p" }] }] });
    expect(hooksWith([item])).toEqual({ Stop: stop });
    expect(hooksWith([`${item}:0`])).toEqual({ Stop: stop, Notification: [{ hooks: [{ type: "prompt", prompt: "p" }] }] });
    expect(hooksWith([hookKey])).toEqual({ Notification: [{ hooks: [{ type: "command", command: "/usr/bin/jq -r .m" }, { type: "prompt", prompt: "p" }] }] });
  });

  it("a suit with rules on a claude without --append-system-prompt-file refuses to compile", async () => {
    writeLibraryFile("rules", "style", { "a.md": "Be brief.\n" });
    const caps = await claudeCaps(["--append-system-prompt-file"]);
    const withRules = await builtFrom({ r: { yaml: "rules: [style]\n", skills: {} } }, "r");
    expect(() => compiledFor(claudeAdapter(), inputOf(withRules, { adapterVersion: AV, caps }))).toThrow(/--append-system-prompt-file/);
    const none = await builtFrom({ n: { yaml: "", skills: {} } }, "n");
    expect(compiledFor(claudeAdapter(), inputOf(none, { adapterVersion: AV, caps })).args).not.toContain("--append-system-prompt-file");
  });

  it("compile reads only its input: the same input compiles the same with another HOME", async () => {
    const input = await claudeInput({ s: { yaml: "permissions: {shell: deny}\n", skills: {} } }, "s", { caps: CLAUDE_CAPS });
    const a = treeOf(compiledFor(claudeAdapter(), input, { cache: freshCache() }).artifactDir);
    syntheticClaudeHome({ ".claude/settings.json": JSON.stringify({ permissions: { allow: ["Bash"] } }) });
    expect(treeOf(compiledFor(claudeAdapter(), input, { cache: freshCache() }).artifactDir)).toEqual(a);
  });

  it.skipIf(!claudeRunnable)("the real validator accepts a compiled fixture plugin", async () => {
    syntheticClaudeHome({});
    writeGoldenLibrary();
    const probe = await probeClaude();
    const input: CompileInput = await claudeInput(GOLDEN, "g", {
      caps: probe.capabilities.interactive,
      harnessBinary: probe.binary,
      harnessVersion: probe.version,
      validator: probe.validator,
    });
    const r = compiledFor(claudeAdapter(), input);
    const out = { args: r.args, env: r.env, notes: r.notes };
    expect(await validateClaude(r.artifactDir, out, input)).toEqual({ kind: probe.validator, ok: true, messages: [] });

    // A bad manifest: the message names the field, not just the exit status.
    expect(probe.validator).toBe("native");
    const bad = copyOf(r.artifactDir);
    fs.writeFileSync(path.join(bad, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "Bad Name", version: "0.0.0", description: "d" }));
    const v = await validateClaude(bad, out, input);
    expect(v.ok).toBe(false);
    expect(v.messages.some((m) => m.startsWith("name:"))).toBe(true);
    expect(v.messages.join("\n")).not.toMatch(/exited|README/);
  });
});
