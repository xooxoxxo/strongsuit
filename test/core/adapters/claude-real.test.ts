/**
 * The Claude recorder check (plan Task 17): the real `claude` binary, run
 * headless with a suit's compiled arguments, talks only to a loopback
 * recorder (`test/core/e2e/recorder.mjs`) that answers every model request
 * with an error. No model runs and no real key is used: `ANTHROPIC_API_KEY`
 * is a dummy, `HOME` is a synthetic Claude home, and any other HTTP(S)
 * traffic is sent to the recorder as a proxy, which refuses it.
 *
 * The suit holds an included skill and server (`incl`); the synthetic home
 * holds an excluded skill and server (`excl`). The request must list only
 * the included ones, and only the included server may start. A control run
 * without `--strict-mcp-config` and `skillOverrides` must see the excluded
 * ones, so the check can fail.
 *
 * Every test here needs the real claude (`it.skipIf(!claudeRunnable)`); CI
 * runs this file on the pinned version and fails on any skip.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Invocation } from "../../../src/core/adapter.js";
import { claudeAdapter } from "../../../src/core/adapters/claude/index.js";
import { prepare } from "../../../src/core/prepare.js";
import { claudeRunnable, fakeResolver, FIXTURE_SERVER_MJS, outsideDir, reviewedLocal, syntheticClaudeHome, useTempHome } from "../helpers.js";

useTempHome();

const RECORDER_MJS = fileURLToPath(new URL("../e2e/recorder.mjs", import.meta.url));
const T = 180_000;
const CLAUDE_TIMEOUT = 120_000;

const INCL_DESC = "Included fixture skill 5b1e: answers incl questions.";
const EXCL_DESC = "Excluded fixture skill 9c4d: answers excl questions.";
const SUIT_DUPE_DESC = "Suit copy of the dupe skill 2a7f.";
const AMBIENT_DUPE_DESC = "Ambient copy of the dupe skill 6e08.";

const skillMd = (name: string, description: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n\nSay ${name}.\n`;

const lines = (file: string): Record<string, any>[] =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l))
    : [];

/** Starts the recorder (hard timeout); resolves once it listens. It is stopped when the test ends. */
async function startRecorder(file: string): Promise<string> {
  const child = spawn(process.execPath, [RECORDER_MJS, file], { stdio: ["pipe", "pipe", "inherit"], timeout: T, killSignal: "SIGKILL" });
  onTestFinished(() => {
    child.stdin?.end();
    child.kill("SIGKILL");
  });
  const first = await new Promise<string>((resolve, reject) => {
    const rl = readline.createInterface({ input: child.stdout! });
    rl.once("line", (l) => {
      rl.close();
      resolve(l);
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`recorder exited ${code} before listening`)));
  });
  return `http://127.0.0.1:${(JSON.parse(first) as { port: number }).port}`;
}

/**
 * The environment the real claude runs in: the synthetic `HOME`, the
 * recorder as the API and as the proxy, a dummy key, no nonessential
 * traffic, and none of the caller's own credentials or Claude settings.
 */
function claudeEnv(inv: Invocation, home: string, url: string, markers: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...inv.env };
  for (const k of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|CLAUDECODE$|AWS_|GOOGLE_|VERTEX_|MCP_)/.test(k) || /^(https?|all|no)_proxy$/i.test(k)) delete env[k];
  }
  return {
    ...env,
    STRONGSUIT_SESSION_ID: inv.env.STRONGSUIT_SESSION_ID,
    HOME: home,
    USERPROFILE: home,
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: "dummy",
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    NO_PROXY: "127.0.0.1,localhost",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    FIXTURE_MARKERS: markers,
  };
}

interface Arm {
  /** Every recorded `/v1/messages…` body, as JSON text. */
  requests: string;
  /** The names of the fixture servers that started, and where. */
  started: { name: string; cwd: string }[];
}

interface Setup {
  /** Skills of the synthetic home: name → description. */
  ambientSkills: Record<string, string>;
  /** Skills of the suit: name → description. */
  suitSkills: Record<string, string>;
  /** Gives server `incl` a `cwd` (the R50 canary): prepare then needs consent to that loss. */
  withCwd?: boolean;
  /** Changes the compiled invocation before the run (the control arm). */
  alter?: (inv: Invocation, scratch: string, serverCwd: string) => void;
}

/**
 * Reviews suit `s` (its skills, and server `incl`, with a `cwd` when asked),
 * prepares it with the real claude probe, and runs
 * `claude -p x <compiled args> --session-id <uuid>` against the recorder.
 */
async function runArm(o: Setup): Promise<Arm & { serverCwd: string; work: string }> {
  const scratch = outsideDir();
  const serverCwd = path.join(scratch, "server-cwd");
  const work = path.join(scratch, "work");
  fs.mkdirSync(serverCwd);
  fs.mkdirSync(work);
  const files: Record<string, string> = {
    ".claude.json": JSON.stringify({ mcpServers: { excl: { command: process.execPath, args: [FIXTURE_SERVER_MJS, "excl"] } } }),
  };
  for (const [name, desc] of Object.entries(o.ambientSkills)) files[`.claude/skills/${name}/SKILL.md`] = skillMd(name, desc);
  const home = syntheticClaudeHome(files);

  const skills: Record<string, string> = {};
  for (const [name, desc] of Object.entries(o.suitSkills)) skills[name] = skillMd(name, desc);
  const sq = (s: string) => `'${s.split("'").join("''")}'`;
  await reviewedLocal(
    "s",
    `skills: [${Object.keys(skills).join(", ")}]\nmcp:\n  incl: {command: ${sq(process.execPath)}, args: [${sq(FIXTURE_SERVER_MJS)}, incl]${o.withCwd === true ? `, cwd: ${sq(serverCwd)}` : ""}}\n`,
    skills,
  );

  // The inventory leaves out claude.ai connectors when a key is set, as it is for the run.
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "dummy";
  onTestFinished(() => {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  });
  const adapter = claudeAdapter();
  const prepared = (degradedConsent?: string) =>
    prepare({ spec: "s", adapter, cwd: work, args: ["-p", "x"], resume: false, flags: { degradedConsent }, resolver: fakeResolver });
  let r = await prepared();
  if (o.withCwd === true) {
    // R50: a server's cwd is a degraded-security loss; it launches only with consent to it.
    if (r.ok || r.reason !== "blocked" || r.lossDigest === undefined) throw new Error("expected the cwd loss to block");
    expect(r.details).toEqual([expect.stringMatching(/^claude \S+ starts MCP server 'incl' in the session directory, not /)]);
    r = await prepared(r.lossDigest);
  }
  if (!r.ok) throw new Error(`prepare: ${r.reason}: ${r.details.join("; ")}`);
  const id = randomUUID();
  const sessionHome = path.join(scratch, "session");
  fs.mkdirSync(sessionHome, { mode: 0o700 });
  const inv = adapter.invocation(r.compiled, r.input, { sessionId: id, sessionHome, cwd: work, nativeId: id, resume: false }, r.parsed);
  expect(inv.args).toContain("-p");
  expect(inv.args.slice(-2)).toEqual(["--session-id", id]);
  o.alter?.(inv, scratch, serverCwd);

  const recordFile = path.join(scratch, "requests.jsonl");
  const markers = path.join(scratch, "markers.jsonl");
  const url = await startRecorder(recordFile);
  const run = spawnSync(inv.bin, inv.args, {
    cwd: inv.cwd,
    env: claudeEnv(inv, home, url, markers),
    input: "",
    encoding: "utf8",
    timeout: CLAUDE_TIMEOUT,
    killSignal: "SIGKILL",
  });
  if (run.error !== undefined) throw run.error;
  expect(run.signal, `claude was killed (stdout: ${run.stdout}; stderr: ${run.stderr})`).toBeNull();

  const recorded = lines(recordFile);
  // Nothing tried to leave the machine through the proxy.
  expect(recorded.filter((e) => e.method === "CONNECT" || !String(e.path).startsWith("/")).map((e) => `${e.method} ${e.path}`)).toEqual([]);
  const requests = recorded
    .filter((e) => typeof e.path === "string" && e.path.startsWith("/v1/messages"))
    .map((e) => JSON.stringify(e.body));
  expect(requests.length, `no model request reached the recorder (stdout: ${run.stdout}; stderr: ${run.stderr})`).toBeGreaterThan(0);
  return { requests: requests.join("\n"), started: lines(markers).map((m) => ({ name: m.name, cwd: m.cwd })), serverCwd, work };
}

/** Writes a copy of mcp.json whose `incl` entry has `cwd: serverCwd`, and points `--mcp-config` at it. */
function withServerCwd(inv: Invocation, scratch: string, serverCwd: string): void {
  const at = inv.args.indexOf("--mcp-config") + 1;
  const doc = JSON.parse(fs.readFileSync(inv.args[at], "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
  expect(doc.mcpServers.incl.cwd).toBeUndefined();
  doc.mcpServers.incl.cwd = serverCwd;
  const copy = path.join(scratch, "mcp-cwd.json");
  fs.writeFileSync(copy, JSON.stringify(doc));
  inv.args[at] = copy;
}

/** Drops `--strict-mcp-config`, and `skillOverrides` from the settings file (a copy in `scratch`). */
function withoutHiding(inv: Invocation, scratch: string): void {
  const strict = inv.args.indexOf("--strict-mcp-config");
  expect(strict).toBeGreaterThan(-1);
  inv.args.splice(strict, 1);
  const at = inv.args.indexOf("--settings") + 1;
  const settings = JSON.parse(fs.readFileSync(inv.args[at], "utf8")) as Record<string, unknown>;
  expect(settings.skillOverrides).toBeDefined();
  delete settings.skillOverrides;
  const copy = path.join(scratch, "settings-control.json");
  fs.writeFileSync(copy, JSON.stringify(settings));
  inv.args[at] = copy;
}

describe.skipIf(process.platform === "win32")("claude recorder check", () => {
  it.skipIf(!claudeRunnable)(
    "the request lists the suit's skill and server and not the excluded ones; only the included server starts",
    async () => {
      const arm = await runArm({ ambientSkills: { exclskill: EXCL_DESC }, suitSkills: { inclskill: INCL_DESC } });
      expect(arm.requests).toContain("incl_ping");
      expect(arm.requests).not.toContain("excl_ping");
      expect(arm.requests).toContain(INCL_DESC);
      expect(arm.requests).not.toContain(EXCL_DESC);
      expect(arm.started.map((s) => s.name)).toContain("incl");
      expect(arm.started.map((s) => s.name)).not.toContain("excl");
    },
    T,
  );

  it.skipIf(!claudeRunnable)(
    "canary (ruling R50): claude ignores a stdio server's cwd and starts it in its own cwd",
    async () => {
      // Compile omits `cwd` (R50), so the canary puts it back into a copy of mcp.json.
      const arm = await runArm({ ambientSkills: {}, suitSkills: { inclskill: INCL_DESC }, withCwd: true, alter: withServerCwd });
      const incl = arm.started.filter((s) => s.name === "incl");
      expect(incl.length).toBeGreaterThan(0);
      // When this fails, claude honours cwd: drop the R50 loss and emit cwd again.
      for (const s of incl) expect(fs.realpathSync(s.cwd)).toBe(fs.realpathSync(arm.work));
      expect(fs.realpathSync(arm.work)).not.toBe(fs.realpathSync(arm.serverCwd));
    },
    T,
  );

  it.skipIf(!claudeRunnable)(
    "control: without --strict-mcp-config and skillOverrides the excluded skill and server reach the request",
    async () => {
      const arm = await runArm({ ambientSkills: { exclskill: EXCL_DESC }, suitSkills: { inclskill: INCL_DESC }, alter: withoutHiding });
      expect(arm.requests).toContain("incl_ping");
      expect(arm.requests).toContain("excl_ping");
      expect(arm.requests).toContain(EXCL_DESC);
      expect(arm.started.map((s) => s.name)).toContain("excl");
    },
    T,
  );

  it.skipIf(!claudeRunnable)(
    "a suit skill named like an ambient skill, as compiled: skillOverrides hides the ambient copy and keeps the suit's",
    async () => {
      const arm = await runArm({ ambientSkills: { dupe: AMBIENT_DUPE_DESC }, suitSkills: { dupe: SUIT_DUPE_DESC } });
      expect(arm.requests).toContain(SUIT_DUPE_DESC);
      expect(arm.requests).not.toContain(AMBIENT_DUPE_DESC);
    },
    T,
  );

  it.skipIf(!claudeRunnable)(
    "control: without skillOverrides both copies of the same-named skill reach the request",
    async () => {
      const arm = await runArm({ ambientSkills: { dupe: AMBIENT_DUPE_DESC }, suitSkills: { dupe: SUIT_DUPE_DESC }, alter: withoutHiding });
      expect(arm.requests).toContain(SUIT_DUPE_DESC);
      expect(arm.requests).toContain(AMBIENT_DUPE_DESC);
    },
    T,
  );
});
