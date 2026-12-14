/**
 * The real-Codex check (M3 C7): the real `codex` binary reads what a suit
 * compiled. No model runs and no login is used. `--strict-config`,
 * `debug prompt-input` and `mcp list` never call a provider; the one test that
 * starts a thread (`codex exec`) points the provider at a loopback recorder
 * (`test/core/e2e/recorder.mjs`) that answers every request with an error,
 * with a dummy key and every other HTTP(S) request refused by the same
 * recorder as the proxy.
 *
 * The suit holds a skill and a server (`incl`); the synthetic home holds an
 * excluded skill in `~/.agents`, one in the repo and a server (`excl`). A
 * control arm without the profile's hiding must see them, so the check can
 * fail.
 *
 * Runs only with `STRONGSUIT_CODEX_CHECK=1` and the checked `codex` first on
 * `PATH`, as `.github/workflows/codex-check.yml` does: every test is
 * `it.skipIf(!codexRunnable)`, and CI fails on any skip.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { codexAdapter } from "../../../src/core/adapters/codex/index.js";
import { generatedHome } from "../../../src/core/adapters/codex/compile.js";
import { versionRow } from "../../../src/core/adapters/versions.js";
import { prepare } from "../../../src/core/prepare.js";
import { readToml, writeToml, type TomlTable } from "../../../src/core/toml.js";
import { fakeResolver, FIXTURE_SERVER_MJS, outsideDir, reviewedLocal, syntheticClaudeHome, useTempHome, writeLibraryFile } from "../helpers.js";

useTempHome();

const codexRunnable =
  process.env.STRONGSUIT_CODEX_CHECK === "1" &&
  spawnSync("codex", ["--version"], { encoding: "utf8", timeout: 30_000 }).stdout?.trim() === `codex-cli ${versionRow("codex").version}`;

const RECORDER_MJS = fileURLToPath(new URL("../e2e/recorder.mjs", import.meta.url));
const T = 180_000;
const CODEX_TIMEOUT = 120_000;

const INCL_DESC = "Included fixture skill 5b1e: answers incl questions.";
const EXCL_DESC = "Excluded fixture skill 9c4d: answers excl questions.";
const REPO_DESC = "Excluded repo skill 3f70: answers repo questions.";
const RULE = "Rule marker 8d21: use short sentences.";

const skillMd = (name: string, description: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n\nSay ${name}.\n`;

const sq = (s: string) => `'${s.split("'").join("''")}'`;

function setEnv(vars: Record<string, string | undefined>): void {
  const prev = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  const set = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  for (const [k, v] of Object.entries(vars)) set(k, v);
  onTestFinished(() => {
    for (const [k, v] of prev) set(k, v);
  });
}

/** The environment codex runs in: the synthetic `HOME`, the generated home, and none of the caller's credentials or proxies. */
function codexEnv(codexHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_)/.test(k) || /^(https?|all|no)_proxy$/i.test(k)) delete env[k];
  }
  return { ...env, CODEX_HOME: codexHome, ...extra };
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs codex with no stdin. Asynchronous: the recorder it may talk to must not be blocked. */
async function codex(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Run> {
  const child = spawn("codex", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: CODEX_TIMEOUT, killSignal: "SIGKILL" });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { status, stdout, stderr };
}

/**
 * Reviews suit `s`, prepares it with the real codex probe and validator, and
 * builds the session's generated home as a launch would.
 */
async function wear(o: { permissions?: string; userConfig?: string; project?: string } = {}) {
  const scratch = outsideDir();
  const work = path.join(scratch, "work");
  const userHome = path.join(scratch, "codex");
  const sessionHome = path.join(scratch, "session");
  fs.mkdirSync(path.join(work, ".git"), { recursive: true });
  fs.mkdirSync(sessionHome, { mode: 0o700 });
  const files: [string, string][] = [
    [path.join(work, ".agents", "skills", "reposkill", "SKILL.md"), skillMd("reposkill", REPO_DESC)],
    // A bundled skill of the owner's, so the suit turns the bundled ones off.
    [path.join(userHome, "skills", ".system", "builtin", "SKILL.md"), skillMd("builtin", "Bundled.")],
    [
      path.join(userHome, "config.toml"),
      `${o.userConfig ?? ""}\n[mcp_servers.excl]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(FIXTURE_SERVER_MJS)}, "excl"]\n` +
        `[plugins."p@m"]\nenabled = true\n[plugins."p@m".mcp_servers.srv]\nenabled = true\n`,
    ],
  ];
  if (o.project !== undefined) {
    files.push([path.join(work, ".codex", "config.toml"), o.project]);
    files[2][1] += `[projects.${JSON.stringify(work)}]\ntrust_level = "trusted"\n`;
  }
  for (const [file, text] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  syntheticClaudeHome({ ".agents/skills/exclskill/SKILL.md": skillMd("exclskill", EXCL_DESC) });
  setEnv({ CODEX_HOME: userHome, OPENAI_API_KEY: "dummy", OPENAI_BASE_URL: undefined });

  writeLibraryFile("rules", "style", { "a.md": `${RULE}\n` });
  await reviewedLocal(
    "s",
    [
      "skills: [inclskill]",
      "rules: [style]",
      "mcp:",
      `  incl: {command: ${sq(process.execPath)}, args: [${sq(FIXTURE_SERVER_MJS)}, incl]}`,
      "  docs: {type: http, url: 'https://docs.example.test/mcp', headers: {X-Team: red}}",
      `permissions: ${o.permissions ?? "{filesystem: read-only, network: deny, shell: prompt, tool_deny: [mcp__docs__fetch]}"}`,
      "",
    ].join("\n"),
    { inclskill: skillMd("inclskill", INCL_DESC) },
  );

  const adapter = codexAdapter();
  const r = await prepare({ spec: "s", adapter, cwd: work, args: [], resume: false, flags: {}, resolver: fakeResolver });
  if (!r.ok) throw new Error(`prepare: ${r.reason}: ${r.details.join("; ")}`);
  const ctx = { sessionId: randomUUID(), sessionHome, cwd: work, nativeId: "", resume: false };
  const inv = adapter.invocation(r.compiled, r.input, ctx, r.parsed);
  const home = generatedHome(sessionHome);
  expect(inv.env.CODEX_HOME).toBe(home);
  const profile = inv.args[inv.args.indexOf("-p") + 1];
  return { adapter, r, ctx, inv, home, work, scratch, profile };
}

type Worn = Awaited<ReturnType<typeof wear>>;

const promptInput = async (w: Worn): Promise<string> => {
  const run = await codex(["-p", w.profile, "debug", "prompt-input"], w.work, codexEnv(w.home));
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
};

const mcpEnabled = async (w: Worn): Promise<Record<string, boolean>> => {
  const run = await codex(["-p", w.profile, "mcp", "list", "--json"], w.work, codexEnv(w.home));
  expect(run.status, run.stderr).toBe(0);
  return Object.fromEntries((JSON.parse(run.stdout) as { name: string; enabled: boolean }[]).map((s) => [s.name, s.enabled]));
};

/** Takes the hiding out of the generated profile: no `skills.config`, and the excluded server enabled. */
function withoutHiding(w: Worn): void {
  const file = path.join(w.home, `${w.profile}.config.toml`);
  const doc = readToml(file) as { skills?: TomlTable; mcp_servers?: Record<string, TomlTable> };
  expect(doc.skills?.config).toBeDefined();
  expect(doc.mcp_servers?.excl.enabled).toBe(false);
  delete doc.skills;
  delete doc.mcp_servers!.excl;
  fs.writeFileSync(file, writeToml(doc as TomlTable));
}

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

describe.skipIf(process.platform === "win32")("real codex check", () => {
  it.skipIf(!codexRunnable)(
    "--strict-config accepts the generated home and profile, and rejects a misspelled field",
    async () => {
      const w = await wear();
      // prepare already ran the adapter's validator with the real codex.
      const strict = () => codex(["--strict-config", "-p", w.profile], w.work, codexEnv(w.home));
      const good = await strict();
      expect(good.stderr).toContain("stdin is not a terminal");
      expect(good.stderr).not.toContain("unknown configuration field");

      const file = path.join(w.home, `${w.profile}.config.toml`);
      fs.writeFileSync(file, `strongsuit_misspelled = 1\n${fs.readFileSync(file, "utf8")}`);
      const bad = await strict();
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toMatch(/\.config\.toml:1:1: unknown configuration field `strongsuit_misspelled`/);

      const artifact = path.join(w.scratch, "artifact");
      fs.cpSync(w.r.compiled.artifactDir, artifact, { recursive: true });
      const copy = path.join(artifact, "home", `${w.profile}.config.toml`);
      expect((await w.adapter.validate(artifact, w.r.compiled, w.r.input)).ok).toBe(true);
      fs.chmodSync(copy, 0o644);
      fs.writeFileSync(copy, `strongsuit_misspelled = 1\n${fs.readFileSync(copy, "utf8")}`);
      const v = await w.adapter.validate(artifact, w.r.compiled, w.r.input);
      expect(v.ok).toBe(false);
      expect(v.messages).toEqual([expect.stringContaining("unknown configuration field `strongsuit_misspelled`")]);
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "--strict-config accepts the profile of a suit that denies the shell",
    async () => {
      // prepare fails when the real validator refuses the profile.
      const w = await wear({ permissions: "{filesystem: workspace-write, network: allow, shell: deny}" });
      expect(readToml(path.join(w.home, `${w.profile}.config.toml`)).features).toEqual({ shell_tool: false });
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "the prompt lists the suit's skill and rules and not the excluded skills",
    async () => {
      const w = await wear();
      const out = await promptInput(w);
      expect(out).toContain(INCL_DESC);
      expect(out).toContain(RULE);
      expect(out).not.toContain(EXCL_DESC);
      expect(out).not.toContain(REPO_DESC);
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "mcp list shows the suit's servers enabled and the excluded one disabled",
    async () => {
      const w = await wear();
      expect(await mcpEnabled(w)).toMatchObject({ incl: true, docs: true, excl: false });
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "control: without the profile's hiding the excluded skills reach the prompt",
    async () => {
      const w = await wear();
      withoutHiding(w);
      const out = await promptInput(w);
      expect(out).toContain(EXCL_DESC);
      expect(out).toContain(REPO_DESC);
      // The excluded server is the suit's only through the hiding entry: without it the generated home has none.
      expect(Object.keys(await mcpEnabled(w))).not.toContain("excl");
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "a trusted project's server stays disabled, and (canary) its approval policy beats the profile's",
    async () => {
      const w = await wear({ project: `[mcp_servers.theirs]\ncommand = ${JSON.stringify(process.execPath)}\n` });
      expect(await mcpEnabled(w)).toMatchObject({ incl: true, theirs: false });
      expect(await promptInput(w)).not.toContain("Approval policy is currently never");
      // Why the adapter refuses such a project: when this fails, Codex puts the profile on top.
      fs.writeFileSync(path.join(w.work, ".codex", "config.toml"), 'approval_policy = "never"\n');
      expect(await promptInput(w)).toContain("Approval policy is currently never");
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "a thread records its id where the adapter looks, and resume takes the same arguments",
    async () => {
      const record = path.join(outsideDir(), "requests.jsonl");
      const url = await startRecorder(record);
      const w = await wear({
        userConfig:
          `model_provider = "rec"\n[model_providers.rec]\nname = "rec"\nbase_url = "${url}/v1"\nenv_key = "REC_KEY"\n` +
          `request_max_retries = 0\nstream_max_retries = 0\n`,
      });
      const env = codexEnv(w.home, { REC_KEY: "dummy", HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: "127.0.0.1,localhost" });
      const run = await codex([...w.inv.args, "exec", "--skip-git-repo-check", "x"], w.work, env);

      const requests = fs
        .readFileSync(record, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { method: string; path: string; body: unknown })
        .filter((e) => e.method === "POST" && e.path === "/v1/responses")
        .map((e) => JSON.stringify(e.body))
        .join("\n");
      expect(requests, `no model request reached the recorder: ${run.stderr}`).toContain(INCL_DESC);
      expect(requests).toContain(RULE);
      expect(requests).not.toContain(EXCL_DESC);

      const thread = w.adapter.nativeIdIn!(w.ctx.sessionHome);
      expect(thread, run.stderr).toBeDefined();
      expect(run.stderr).toContain(`session id: ${thread}`);

      const resume = w.adapter.invocation(w.r.compiled, w.r.input, { ...w.ctx, nativeId: thread!, resume: true }, w.r.parsed);
      expect(resume.args.slice(0, 2)).toEqual(["resume", thread]);
      const again = await codex(resume.args, w.work, codexEnv(w.home));
      expect(again.stderr).toContain("stdin is not a terminal");
    },
    T,
  );
});
