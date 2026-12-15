/**
 * The user outcome on Codex, end to end (M3 C7), through the real CLI
 * (`runCli`: `main(argv)` with a prompter that counts prompts). The `codex`
 * on `PATH` is `fake-codex.mjs`: no network, no model, no login.
 *
 * `suit new`, the first `suit run <suit> codex` that asks once, what the
 * generated home holds and hides, the servers Codex can't be given, and
 * `suit resume` back into the same home and thread.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { strongsuitHome, suitsDir } from "../../../src/core/home.js";
import { sessionHome, sessionsFor } from "../../../src/core/launch/sessions.js";
import { readToml, type TomlTable } from "../../../src/core/toml.js";
import { outsideDir, reviewedLocal, runCli, syntheticClaudeHome, useTempHome, writeLibraryFile } from "../helpers.js";

useTempHome();

const T = 120_000;
const FAKE_CODEX_MJS = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const ENV = ["PATH", "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "FAKE_CODEX_LOG", "FAKE_CODEX_THREAD"];

function keepEnv(): void {
  const prev = ENV.map((n) => [n, process.env[n]] as const);
  onTestFinished(() => {
    for (const [n, v] of prev) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  });
}

/** Puts `fake-codex.mjs` first on `PATH` as `codex`, logging to `logFile`. */
function withFakeCodex(): { logFile: string } {
  const dir = outsideDir();
  const logFile = path.join(dir, "codex.log");
  const sq = (s: string) => `'${s.split("'").join("'\\''")}'`;
  fs.writeFileSync(path.join(dir, "codex"), `#!/bin/sh\nexec ${sq(process.execPath)} ${sq(FAKE_CODEX_MJS)} "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.FAKE_CODEX_LOG = logFile;
  return { logFile };
}

/** Every regular file under `dir`, links not followed. */
function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return listFiles(p);
    return e.isFile() ? [p] : [];
  });
}

describe.skipIf(process.platform === "win32")("a codex suit, end to end", () => {
  it(
    "asks once, launches in its own home with the owner's skill and server hidden, and resumes the same thread there",
    async () => {
      keepEnv();
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_BASE_URL;
      const prevCwd = process.cwd();
      process.chdir(outsideDir());
      onTestFinished(() => process.chdir(prevCwd));

      // The owner: a skill in ~/.agents, a login and an MCP server in their Codex home.
      const home = syntheticClaudeHome({ ".agents/skills/theirs/SKILL.md": "---\nname: theirs\ndescription: theirs\n---\n" });
      const userCodex = path.join(home, ".codex");
      fs.mkdirSync(userCodex);
      fs.writeFileSync(path.join(userCodex, "auth.json"), '{"fake":"login"}');
      const ownerConfig = 'model = "gpt-owner"\nnotify = ["x"]\n[features]\nhooks = true\n[mcp_servers.mine]\ncommand = "mine"\n';
      fs.writeFileSync(path.join(userCodex, "config.toml"), ownerConfig);
      // Their home's instructions, exec-policy rules and hooks: a suit session carries the rules (H4) and loads neither of the others.
      fs.writeFileSync(path.join(userCodex, "AGENTS.md"), "mine");
      fs.mkdirSync(path.join(userCodex, "rules"));
      fs.writeFileSync(path.join(userCodex, "rules", "own.rules"), "x");
      fs.writeFileSync(path.join(userCodex, "hooks.json"), '{"Stop":[{"type":"command"}]}');
      process.env.CODEX_HOME = userCodex;

      const { logFile } = withFakeCodex();
      process.env.FAKE_CODEX_THREAD = "thread-e2e";
      const calls = () =>
        fs
          .readFileSync(logFile, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string> });

      writeLibraryFile("skills", "alpha", { "SKILL.md": "---\nname: alpha\ndescription: alpha skill\n---\nalpha body\n" });
      writeLibraryFile("rules", "style", { "a.md": "Use short sentences.\n" });
      expect((await runCli(["new", "coding", "--skills", "alpha"])).code).toBe(0);
      fs.appendFileSync(
        path.join(suitsDir(), "coding", "suit.yaml"),
        [
          "rules: [style]",
          "mcp:",
          "  files: {command: node, args: [--stdio]}",
          "  stream: {type: sse, url: 'https://stream.example.test/sse'}",
          "permissions: {filesystem: read-only, shell: prompt}",
          "",
        ].join("\n"),
      );

      // First run: one prompt. The server Codex can't be given is named.
      const first = await runCli(["run", "coding", "codex"], { tty: true, answers: [true] });
      expect(first.code, first.stderr).toBe(0);
      expect(first.prompts).toHaveLength(1);
      // The banner counts only what launches.
      expect(first.stderr).toContain("+1 skills +1 MCP");
      expect(first.stderr).toContain("mcp:stream: sse transport isn't supported on codex");

      // The owner's rules are carried and listed as active; their AGENTS.md and hooks are neither.
      expect(first.stderr).toContain("also active from your codex config");
      expect(first.stderr).toContain("rules/own.rules");
      expect(first.stderr).not.toContain("hooks");

      const [rec] = sessionsFor(process.cwd());
      expect(rec).toMatchObject({ harness: "codex", nativeId: "thread-e2e" });
      const generated = path.join(sessionHome(rec.id), "codex-home");
      const profile = rec.artifactKey.slice(0, 12);
      expect(calls()[0].argv).toEqual(["-p", profile, "-s", "read-only"]);
      expect(calls()[0].env.CODEX_HOME).toBe(generated);

      const doc = readToml(path.join(generated, `${profile}.config.toml`)) as {
        mcp_servers: Record<string, TomlTable>;
        skills: { config: { path: string; enabled: boolean }[] };
        approval_policy: string;
      };
      expect(Object.keys(doc.mcp_servers).sort()).toEqual(["files", "mine"]);
      expect(doc.mcp_servers.mine.enabled).toBe(false);
      expect(doc.skills.config).toEqual([{ path: path.join(home, ".agents", "skills", "theirs", "SKILL.md"), enabled: false }]);
      expect(doc.approval_policy).toBe("on-request");
      expect(fs.readFileSync(path.join(generated, "skills", "alpha", "SKILL.md"), "utf8")).toContain("alpha body");
      expect(fs.readFileSync(path.join(generated, "AGENTS.md"), "utf8")).toContain("Use short sentences.");
      const base = readToml(path.join(generated, "config.toml"));
      // Plus the launch directory as untrusted (H3): the owner never trusted it.
      expect(base).toEqual({ model: "gpt-owner", projects: { [fs.realpathSync(process.cwd())]: { trust_level: "untrusted" }, [process.cwd()]: { trust_level: "untrusted" } } });
      expect(fs.readlinkSync(path.join(generated, "auth.json"))).toBe(path.join(userCodex, "auth.json"));

      // Resume: no prompt, same home, same thread; the owner's files are untouched.
      const resumed = await runCli(["resume"]);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.prompts).toEqual([]);
      // A resume compiles its own artifact, so its profile has its own name; the old one is gone.
      const resumedProfile = calls()[1].argv[3];
      expect(calls()[1].argv).toEqual(["resume", "thread-e2e", "-p", resumedProfile, "-s", "read-only"]);
      expect(fs.readdirSync(generated).filter((f) => f.endsWith(".config.toml"))).toEqual([`${resumedProfile}.config.toml`]);
      expect(calls()[1].env.CODEX_HOME).toBe(generated);
      expect(fs.readFileSync(path.join(userCodex, "config.toml"), "utf8")).toBe(ownerConfig);
      expect(fs.readdirSync(userCodex).sort()).toEqual(["AGENTS.md", "auth.json", "config.toml", "hooks.json", "rules"]);
    },
    T,
  );

  it(
    "delivers ${…} values to the servers through Codex's environment only: never on disk, resolved again on resume, a missing one blocks the launch",
    async () => {
      keepEnv();
      const prevCwd = process.cwd();
      process.chdir(outsideDir());
      onTestFinished(() => process.chdir(prevCwd));
      const home = syntheticClaudeHome({ ".codex/auth.json": "{}" });
      const userCodex = path.join(home, ".codex");
      fs.writeFileSync(path.join(userCodex, "config.toml"), '[shell_environment_policy]\nexclude = ["OWNER_ONLY"]\n');
      process.env.CODEX_HOME = userCodex;
      const { logFile } = withFakeCodex();
      process.env.FAKE_CODEX_ENV_NAMES = "FILES_KEY,STRONGSUIT_MCP_KEYED_TOKEN,STRONGSUIT_MCP_KEYED_HEADER_X_TEAM";
      onTestFinished(() => {
        delete process.env.FAKE_CODEX_ENV_NAMES;
        delete process.env.FILES_KEY;
        delete process.env.KEYED_TOKEN;
        delete process.env.TEAM;
      });
      const calls = () =>
        fs
          .readFileSync(logFile, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as { argv: string[]; env: { hashes?: Record<string, string> } });
      const sha = (v: string) => createHash("sha256").update(v).digest("hex");

      await reviewedLocal(
        "keyed",
        [
          "mcp:",
          "  files: {command: node, args: [--stdio], env: {FILES_KEY: '${FILES_KEY}', MODE: plain}}",
          "  keyed: {type: http, url: 'https://keyed.example.test/mcp', headers: {Authorization: 'Bearer ${KEYED_TOKEN}', X-Team: 'team-${TEAM}'}}",
          "permissions: {filesystem: read-only, shell: prompt}",
          "",
        ].join("\n"),
        {},
      );

      // A value that can't be read blocks the launch, as on Claude: nothing runs and no session is recorded.
      const blocked = await runCli(["run", "keyed", "codex", "--no-input"]);
      expect(blocked.code, blocked.stderr).not.toBe(0);
      expect(blocked.stderr).toMatch(/missing secrets?: .*\$\{FILES_KEY\}/);
      expect(fs.existsSync(logFile)).toBe(false);
      expect(sessionsFor(process.cwd())).toEqual([]);

      process.env.FILES_KEY = "files-key-value-1";
      process.env.KEYED_TOKEN = "keyed-token-value-1";
      process.env.TEAM = "red";
      const first = await runCli(["run", "keyed", "codex", "--no-input"]);
      expect(first.code, first.stderr).toBe(0);
      expect(first.stderr).toContain("+0 skills +2 MCP");
      const seen = calls()[0].env.hashes;
      expect(seen).toEqual({
        FILES_KEY: sha("files-key-value-1"),
        STRONGSUIT_MCP_KEYED_TOKEN: sha("keyed-token-value-1"),
        STRONGSUIT_MCP_KEYED_HEADER_X_TEAM: sha("team-red"),
      });

      // The profile names the variables; no value is in any file strongsuit or Codex keeps for the session, or on its output.
      const [rec] = sessionsFor(process.cwd());
      const generated = path.join(sessionHome(rec.id), "codex-home");
      const doc = readToml(path.join(generated, `${rec.artifactKey.slice(0, 12)}.config.toml`)) as { mcp_servers: Record<string, TomlTable> };
      expect(doc.mcp_servers.files).toMatchObject({ env: { MODE: "plain" }, env_vars: ["FILES_KEY"] });
      expect(doc.mcp_servers.keyed).toMatchObject({ bearer_token_env_var: "STRONGSUIT_MCP_KEYED_TOKEN", env_http_headers: { "X-Team": "STRONGSUIT_MCP_KEYED_HEADER_X_TEAM" } });
      expect(readToml(path.join(generated, "config.toml")).shell_environment_policy).toEqual({
        exclude: ["OWNER_ONLY", "FILES_KEY", "STRONGSUIT_MCP_KEYED_HEADER_X_TEAM", "STRONGSUIT_MCP_KEYED_TOKEN"],
      });
      const values = ["files-key-value-1", "keyed-token-value-1", "team-red"];
      for (const dir of [strongsuitHome(), userCodex]) {
        for (const file of listFiles(dir)) {
          const text = fs.readFileSync(file, "utf8");
          for (const v of values) expect(text.includes(v), `${file} holds a delivered value`).toBe(false);
        }
      }
      for (const v of values) expect(first.stderr + first.stdout).not.toContain(v);

      // Resume resolves again: a changed value is the one Codex gets.
      process.env.KEYED_TOKEN = "keyed-token-value-2";
      const resumed = await runCli(["resume", "--no-input"]);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(calls()[1].env.hashes?.STRONGSUIT_MCP_KEYED_TOKEN).toBe(sha("keyed-token-value-2"));
      for (const file of listFiles(strongsuitHome())) expect(fs.readFileSync(file, "utf8").includes("keyed-token-value-2"), file).toBe(false);

      // Gone on a later resume: blocked again, and nothing new runs.
      delete process.env.KEYED_TOKEN;
      const before = calls().length;
      const gone = await runCli(["resume", "--no-input"]);
      expect(gone.code).not.toBe(0);
      expect(gone.stderr).toContain("${KEYED_TOKEN}");
      expect(calls()).toHaveLength(before);
    },
    T,
  );

  it(
    "never drops a suit hook silently: a required one blocks the launch, an optional one is named",
    async () => {
      keepEnv();
      const prevCwd = process.cwd();
      process.chdir(outsideDir());
      onTestFinished(() => process.chdir(prevCwd));
      const home = syntheticClaudeHome({ ".codex/auth.json": "{}" });
      process.env.CODEX_HOME = path.join(home, ".codex");
      const { logFile } = withFakeCodex();

      await reviewedLocal("guarded", "hooks:\n  - {event: pre_tool_use, command: 'true'}\n", {});
      const blocked = await runCli(["run", "guarded", "codex", "--no-input"]);
      expect(blocked.code, blocked.stderr).toBe(4);
      expect(blocked.stderr).toMatch(/required hook hook:[0-9a-f]{16} \(pre_tool_use\) can't run on codex/);
      expect(fs.existsSync(logFile)).toBe(false);

      await reviewedLocal("nicety", "hooks:\n  - {event: stop, command: 'true', optional: true}\n", {});
      const launched = await runCli(["run", "nicety", "codex", "--no-input"]);
      expect(launched.code, launched.stderr).toBe(0);
      expect(launched.stderr).toContain("stop hooks aren't supported on codex");
    },
    T,
  );
});

