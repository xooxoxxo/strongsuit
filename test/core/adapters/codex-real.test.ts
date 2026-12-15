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
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { codexAdapter } from "../../../src/core/adapters/codex/index.js";
import { generatedHome } from "../../../src/core/adapters/codex/compile.js";
import { versionRow } from "../../../src/core/adapters/versions.js";
import { resolveSecretEnv, systemSecretReader } from "../../../src/core/launch/secret-file.js";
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
const LINKED_DESC = "Linked fixture skill 6a2e: answers linked questions.";
const CODEX_REPO_DESC = "Project codex skill 1d8c: answers codexrepo questions.";
const RULE = "Rule marker 8d21: use short sentences.";
const FIRST_TURN = "history marker 7c3e";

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
async function wear(o: { permissions?: string; userConfig?: string; project?: string; extra?: string; untrusted?: boolean; linked?: boolean } = {}) {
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
    if (o.untrusted !== true) files[2][1] += `[projects.${JSON.stringify(work)}]\ntrust_level = "trusted"\n`;
  }
  if (o.linked === true) {
    // M1: a symlinked skill in ~/.agents/skills, and a trusted project's own .codex/skills.
    const target = path.join(scratch, "linked-target");
    files.push([path.join(target, "SKILL.md"), skillMd("linkedskill", LINKED_DESC)]);
    files.push([path.join(work, ".codex", "skills", "codexrepo", "SKILL.md"), skillMd("codexrepo", CODEX_REPO_DESC)]);
    files[2][1] += `[projects.${JSON.stringify(work)}]\ntrust_level = "trusted"\n`;
  }
  for (const [file, text] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const fakeHome = syntheticClaudeHome({ ".agents/skills/exclskill/SKILL.md": skillMd("exclskill", EXCL_DESC) });
  if (o.linked === true) fs.symlinkSync(path.join(scratch, "linked-target"), path.join(fakeHome, ".agents", "skills", "linkedskill"), "dir");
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
      ...(o.extra === undefined ? [] : [o.extra]),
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

/** Whether the shell tool is in the prompt: `write_stdin` is listed only with it (measured on 0.173.0). */
const shellToolOn = async (w: Worn, extra: string[] = []): Promise<boolean> => {
  const run = await codex(["-p", w.profile, ...extra, "debug", "prompt-input"], w.work, codexEnv(w.home));
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.includes("write_stdin");
};

const DRIVE_TUI = fileURLToPath(new URL("../e2e/drive-tui.py", import.meta.url));

/** The update modal: "Update available · … 1. Update now (runs `npm install -g …`)". The screen text loses letters at cursor moves, so match loosely. */
const UPDATE_MODAL = /updat\w*\s+avail|update now|npm install -g/i;

/** What Codex's TUI shows in its first seconds, run in a pseudo-terminal that types nothing. */
async function tuiScreen(w: Worn): Promise<string> {
  const child = spawn("python3", ["-I", DRIVE_TUI, w.work, "12", "-p", w.profile], { env: codexEnv(w.home), stdio: ["ignore", "pipe", "pipe"], timeout: CODEX_TIMEOUT, killSignal: "SIGKILL" });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return out;
}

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
      // H2: the default suit denies the network, so its profile turns web search off and --strict-config took that key.
      expect(readToml(file).web_search).toBe("disabled");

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
      expect(readToml(path.join(w.home, `${w.profile}.config.toml`)).features).toMatchObject({ shell_tool: false, apps: false });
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
      const run = await codex([...w.inv.args, "exec", "--skip-git-repo-check", FIRST_TURN], w.work, env);

      const modelRequests = (): string =>
        fs
          .readFileSync(record, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as { method: string; path: string; body: unknown })
          .filter((e) => e.method === "POST" && e.path === "/v1/responses")
          .map((e) => JSON.stringify(e.body))
          .join("\n");
      const requests = modelRequests();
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

      // L1: "stdin is not a terminal" comes before Codex looks the thread up, so it proves nothing. Resume through exec instead:
      // the first turn's text must come back in the request (the thread was found and its history replayed), and a random id must not find it.
      const bogus = randomUUID();
      const lost = await codex([...w.inv.args, "exec", "--skip-git-repo-check", "resume", bogus, "second"], w.work, env);
      expect(modelRequests().split(FIRST_TURN).length, `a random thread id resumed something: ${lost.stderr}`).toBe(requests.split(FIRST_TURN).length);
      const found = await codex([...w.inv.args, "exec", "--skip-git-repo-check", "resume", thread!, "second"], w.work, env);
      expect(modelRequests().split(FIRST_TURN).length, `resume didn't replay the first turn: ${found.stderr}`).toBeGreaterThan(requests.split(FIRST_TURN).length);
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "H1: under inherit: ambient the generated home denies a tool of the owner's own server, and the server stays enabled",
    async () => {
      // prepare runs the real validator on the profile (which holds no owner server: it would need a transport of its own).
      const w = await wear({ extra: "inherit: ambient", permissions: "{filesystem: read-only, tool_deny: [mcp__excl__echo]}" });
      const base = readToml(path.join(w.home, "config.toml")) as { mcp_servers?: Record<string, TomlTable> };
      expect(base.mcp_servers?.excl.disabled_tools).toEqual(["echo"]);
      const strict = await codex(["--strict-config", "-p", w.profile], w.work, codexEnv(w.home));
      expect(strict.stderr).toContain("stdin is not a terminal");
      expect(strict.stderr).not.toContain("unknown configuration field");
      expect(await mcpEnabled(w)).toMatchObject({ excl: true });
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "H3: in a directory the owner hasn't trusted the generated home says untrusted, so the project's config stays out",
    async () => {
      const w = await wear({ project: 'approval_policy = "never"\n', untrusted: true });
      const base = readToml(path.join(w.home, "config.toml")) as { projects?: Record<string, { trust_level?: string }> };
      expect(base.projects?.[w.work]?.trust_level ?? base.projects?.[fs.realpathSync(w.work)]?.trust_level).toBe("untrusted");
      expect(await promptInput(w)).not.toContain("Approval policy is currently never");
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "M1: a symlinked skill and a trusted project's .codex/skills are hidden, and visible without the hiding",
    async () => {
      const w = await wear({ linked: true });
      const out = await promptInput(w);
      expect(out).not.toContain(LINKED_DESC);
      expect(out).not.toContain(CODEX_REPO_DESC);
      withoutHiding(w);
      const open = await promptInput(w);
      expect(open).toContain(LINKED_DESC);
      expect(open).toContain(CODEX_REPO_DESC);
    },
    T,
  );

  describe("XO-522: ${…} values reach the servers and not the shell tool", () => {
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    const SRC = { files: "files-secret-value-91ac", token: "bearer-secret-value-5d02", team: "team-secret-value-77be" };

    /** The generated home of a suit with a stdio server and an http server that both hold references; the values live only in the test's own environment. */
    async function delivering(o: { userConfig?: string; markers: string; url: string }) {
      setEnv({ XO_SRC_FILES: SRC.files, XO_SRC_TOKEN: SRC.token, XO_SRC_TEAM: SRC.team });
      const w = await wear({
        userConfig: o.userConfig,
        extra: [
          `  fix: {command: ${sq(process.execPath)}, args: [${sq(FIXTURE_SERVER_MJS)}, fix], env: {FIXTURE_MARKERS: ${sq(o.markers)}, FIXTURE_ENV_NAMES: 'XO_FIX_KEY', XO_FIX_KEY: '\${XO_SRC_FILES}'}}`,
          `  hdr: {type: http, url: '${o.url}', headers: {Authorization: 'Bearer \${XO_SRC_TOKEN}', X-Team: 'team-\${XO_SRC_TEAM}'}}`,
        ].join("\n"),
      });
      expect(w.inv.secretEnv).toBeDefined();
      // What the launcher does at every launch and resume: resolve in memory, hand to the spawned process only.
      const delivered = resolveSecretEnv(w.inv.secretEnv!, systemSecretReader());
      return { w, delivered };
    }

    /** A loopback MCP endpoint that records what each request's `Authorization` and `X-Team` headers hash to. */
    async function headerServer(): Promise<{ url: string; seen: { authorization?: string; team?: string }[] }> {
      const seen: { authorization?: string; team?: string }[] = [];
      const server = http.createServer((req, res) => {
        const h = (n: string) => (typeof req.headers[n] === "string" ? sha(req.headers[n] as string) : undefined);
        seen.push({ authorization: h("authorization"), team: h("x-team") });
        req.resume();
        res.writeHead(404, { "content-type": "text/plain", connection: "close" });
        res.end("no");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        server.closeAllConnections();
        server.close();
      });
      return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, seen };
    }

    it.skipIf(!codexRunnable)(
      "the stdio server gets its variable from env_vars, and the http server's bearer token and header arrive under the generated names",
      async () => {
        const markers = path.join(outsideDir(), "markers.jsonl");
        const record = path.join(outsideDir(), "requests.jsonl");
        const modelUrl = await startRecorder(record);
        const headers = await headerServer();
        const { w, delivered } = await delivering({
          markers,
          url: headers.url,
          userConfig: `model_provider = "rec"\n[model_providers.rec]\nname = "rec"\nbase_url = "${modelUrl}/v1"\nenv_key = "REC_KEY"\nrequest_max_retries = 0\nstream_max_retries = 0\n`,
        });
        // The profile names the variables and holds no value.
        const profileText = fs.readFileSync(path.join(w.home, `${w.profile}.config.toml`), "utf8");
        for (const v of Object.values(SRC)) expect(profileText).not.toContain(v);
        expect(Object.keys(delivered).sort()).toEqual(["STRONGSUIT_MCP_HDR_HEADER_X_TEAM", "STRONGSUIT_MCP_HDR_TOKEN", "XO_FIX_KEY"]);

        const env = codexEnv(w.home, { REC_KEY: "dummy", HTTP_PROXY: modelUrl, HTTPS_PROXY: modelUrl, NO_PROXY: "127.0.0.1,localhost", ...delivered });
        const run = await codex([...w.inv.args, "exec", "--skip-git-repo-check", FIRST_TURN], w.work, env);

        const started = fs.existsSync(markers) ? fs.readFileSync(markers, "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { name: string; envHashes: Record<string, string> }) : [];
        expect(started.find((m) => m.name === "fix"), `the stdio server never started: ${run.stderr}`).toBeDefined();
        expect(started.find((m) => m.name === "fix")!.envHashes).toEqual({ XO_FIX_KEY: sha(SRC.files) });
        // Codex adds "Bearer " to bearer_token_env_var's value; the other header is the variable's value as it is.
        expect(headers.seen.length, `the http server was never called: ${run.stderr}`).toBeGreaterThan(0);
        expect(headers.seen[0]).toEqual({ authorization: sha(`Bearer ${SRC.token}`), team: sha(`team-${SRC.team}`) });
      },
      T,
    );

    /** The shell tool's environment: `codex sandbox` runs a command with the profile's shell_environment_policy. No model runs. */
    async function shellEnv(w: Worn, delivered: Record<string, string>): Promise<string> {
      // The `${…}` sources are the owner's own variables, visible to anything they run; the check is on the delivered names.
      const env = codexEnv(w.home, { XO_OWNER_ONLY: "owner-only-value", ...delivered });
      for (const k of Object.keys(env)) if (k.startsWith("XO_SRC_")) delete env[k];
      const run = await codex(["sandbox", "-p", w.profile, "--", "/usr/bin/env"], w.work, env);
      expect(run.status, run.stderr).toBe(0);
      return run.stdout;
    }

    it.skipIf(!codexRunnable)(
      "control and check: the shell tool's environment lacks the delivered variables and the owner's own excluded one; without the exclusion it has them",
      async () => {
        const { w, delivered } = await delivering({ markers: path.join(outsideDir(), "m"), url: "http://127.0.0.1:9/mcp", userConfig: '[shell_environment_policy]\nexclude = ["XO_OWNER_ONLY"]\n' });
        // --strict-config takes the generated home with the policy in its base.
        const strict = await codex(["--strict-config", "-p", w.profile], w.work, codexEnv(w.home));
        expect(strict.stderr).toContain("stdin is not a terminal");
        expect(strict.stderr).not.toContain("unknown configuration field");

        const out = await shellEnv(w, delivered);
        expect(out).toContain("PATH=");
        for (const name of Object.keys(delivered)) expect(out).not.toMatch(new RegExp(`^${name}=`, "m"));
        for (const v of Object.values(delivered)) expect(out).not.toContain(v);
        expect(out).not.toContain("XO_OWNER_ONLY=");

        // Control: take the delivered names out of the base policy and the shell has them.
        const base = readToml(path.join(w.home, "config.toml")) as { shell_environment_policy: { exclude: string[] } };
        expect(base.shell_environment_policy.exclude).toEqual(["XO_OWNER_ONLY", ...Object.keys(delivered).sort()]);
        fs.writeFileSync(path.join(w.home, "config.toml"), writeToml({ ...base, shell_environment_policy: { exclude: ["XO_OWNER_ONLY"] } } as TomlTable));
        const open = await shellEnv(w, delivered);
        expect(open).toContain("XO_FIX_KEY=");
        expect(open).toContain(`STRONGSUIT_MCP_HDR_TOKEN=${SRC.token}`);
      },
      T,
    );

    it.skipIf(!codexRunnable)(
      "an owner who uses the filters form keeps their own entry and gets the delivered names added in that form",
      async () => {
        const { w, delivered } = await delivering({ markers: path.join(outsideDir(), "m"), url: "http://127.0.0.1:9/mcp", userConfig: '[shell_environment_policy.filters]\nXO_OWNER_ONLY = "exclude"\n' });
        const strict = await codex(["--strict-config", "-p", w.profile], w.work, codexEnv(w.home));
        expect(strict.stderr).toContain("stdin is not a terminal");
        expect(strict.stderr).not.toContain("unknown configuration field");
        const out = await shellEnv(w, delivered);
        expect(out).toContain("PATH=");
        for (const name of Object.keys(delivered)) expect(out).not.toMatch(new RegExp(`^${name}=`, "m"));
        expect(out).not.toContain("XO_OWNER_ONLY=");
      },
      T,
    );

    it.skipIf(!codexRunnable)(
      "canary: a profile's shell policy over the base replaces the owner's exclusions instead of adding to them (why the names go in the base)",
      async () => {
        const { w, delivered } = await delivering({ markers: path.join(outsideDir(), "m"), url: "http://127.0.0.1:9/mcp", userConfig: '[shell_environment_policy]\nexclude = ["XO_OWNER_ONLY"]\n' });
        const file = path.join(w.home, `${w.profile}.config.toml`);
        fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}\n[shell_environment_policy]\nexclude = ["XO_FIX_KEY"]\n`);
        // Keep the base without the delivered names, as a profile-only design would.
        const base = readToml(path.join(w.home, "config.toml")) as TomlTable;
        fs.writeFileSync(path.join(w.home, "config.toml"), writeToml({ ...base, shell_environment_policy: { exclude: ["XO_OWNER_ONLY"] } }));
        const out = await shellEnv(w, delivered);
        expect(out).not.toContain("XO_FIX_KEY=");
        expect(out, "Codex now merges the lists: the base form isn't needed any more").toContain("XO_OWNER_ONLY=");
      },
      T,
    );
  });

  it.skipIf(!codexRunnable)(
    "XO-521: --strict-config accepts the locked features and the update switch, and the profile's features beat the base config's",
    async () => {
      // prepare fails when the real validator refuses the profile.
      const w = await wear({ permissions: "{filesystem: read-only}" });
      const profile = readToml(path.join(w.home, `${w.profile}.config.toml`));
      expect(profile.features).toEqual({ apps: false, tool_suggest: false, skill_mcp_dependency_install: false });
      expect(profile.check_for_update_on_startup).toBe(false);
      // `apps` and the other two leave no trace in the prompt without a login, so the layering is measured on `shell_tool`:
      // the profile's `features` table beats the owner's base config...
      const file = path.join(w.home, `${w.profile}.config.toml`);
      const doc = readToml(file);
      fs.writeFileSync(file, writeToml({ ...doc, features: { ...(doc.features as TomlTable), shell_tool: false } }));
      fs.appendFileSync(path.join(w.home, "config.toml"), "\n[features]\nshell_tool = true\n");
      expect(await shellToolOn(w)).toBe(false);
      // ...and a caller's --enable or -c beats the profile: why args.ts refuses them for the locked features.
      expect(await shellToolOn(w, ["--enable", "shell_tool"])).toBe(true);
      expect(await shellToolOn(w, ["-c", "features.shell_tool=true"])).toBe(true);
    },
    T,
  );

  it.skipIf(!codexRunnable)(
    "XO-521: the TUI shows no update notice with check_for_update_on_startup = false (control: it does without)",
    async () => {
      const w = await wear({ permissions: "{filesystem: read-only}" });
      // What Codex's background check leaves behind after a first launch: a newer version, so a later launch or resume would offer it.
      fs.writeFileSync(path.join(w.home, "version.json"), JSON.stringify({ latest_version: "99.0.0", last_checked_at: new Date().toISOString(), dismissed_version: null }));
      expect(await tuiScreen(w)).not.toMatch(UPDATE_MODAL);
      const file = path.join(w.home, `${w.profile}.config.toml`);
      const doc = readToml(file);
      delete doc.check_for_update_on_startup;
      fs.writeFileSync(file, writeToml(doc));
      expect(await tuiScreen(w), "the control arm must see the notice, or this test proves nothing").toMatch(UPDATE_MODAL);
    },
    T,
  );
});
