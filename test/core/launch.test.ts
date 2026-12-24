/**
 * The launcher (plan Task 13): prepare, the banner, the per-invocation
 * secret file, session records, and spawning claude. The `claude` here is
 * `test/core/e2e/fake-claude.mjs` on `PATH` (never a model call), and every
 * spawn has a hard timeout.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { CLAUDE_REFUSED_ARGS, CLAUDE_SHORT_VALUE_ALIASES } from "../../src/core/adapters/claude/args.js";
import { CLAUDE_OPTIONAL_FLAGS, CLAUDE_REQUIRED_FLAGS, helpFlags } from "../../src/core/adapters/claude/probe.js";
import { runTool } from "../../src/core/adapters/run-tool.js";
import { strongsuitHome } from "../../src/core/home.js";
import { launchSuit, type LaunchOptions } from "../../src/core/launch/run.js";
import { InsecureUrlError, resolveSecretEnv, writeSecretFile } from "../../src/core/launch/secret-file.js";
import { latestSessionFor, processStart, recordSession, sessionById, sessionsDir, sessionsFor, type SessionRecord } from "../../src/core/launch/sessions.js";
import { MissingSecretError, type SecretReader } from "../../src/core/manifest/secrets.js";
import { FAKE_CLAUDE_MJS, FIXTURE_SERVER_MJS, outsideDir, reviewedLocal, syntheticClaudeHome, useTempHome, withFakeClaudeOnPath } from "./helpers.js";

useTempHome();

const SPAWN_TIMEOUT_MS = 30_000;
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** `spawn` with a hard timeout: a hung child is killed, never left behind. */
const timedSpawn = ((cmd: string, args: readonly string[], opts: SpawnOptions) =>
  spawn(cmd, args, { ...opts, timeout: SPAWN_TIMEOUT_MS, killSignal: "SIGKILL" })) as unknown as typeof spawn;

/** Sets env variables for the current test; the previous values come back when it finishes. */
function withEnv(vars: Record<string, string | undefined>): void {
  const prev = Object.keys(vars).map((k) => [k, Object.hasOwn(process.env, k), process.env[k]] as const);
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  onTestFinished(() => {
    for (const [k, had, v] of prev) {
      if (had) process.env[k] = v;
      else delete process.env[k];
    }
  });
}

function launch(o: Partial<LaunchOptions> & { spec: string; cwd: string }, spawnImpl: typeof spawn = timedSpawn) {
  return launchSuit({ args: [], print: () => {}, ...o }, spawnImpl);
}

const logLines = (file: string): Record<string, any>[] =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));

/** Every secret file left in any session home. */
function leftSecretFiles(): string[] {
  const dir = path.join(strongsuitHome(), "sessions");
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(dir, e.name))) if (f.startsWith("claude-mcp-secret.")) out.push(f);
  }
  return out;
}

const SECRET_SUIT = [
  "mcp:",
  `  sec: {command: '${FIXTURE_SERVER_MJS}', args: [sec], env: {TOKEN: '\${API_TOKEN}'}}`,
  `  pub: {command: '${FIXTURE_SERVER_MJS}', args: [pub]}`,
  "",
].join("\n");

const T = 60_000;

describe.skipIf(process.platform === "win32")("fake-claude.mjs (rulings R6, R7)", () => {
  it("its flag lists equal the TypeScript constants", async () => {
    const fake = (await import(pathToFileURL(FAKE_CLAUDE_MJS).href)) as Record<string, string[]>;
    expect(fake.REQUIRED_FLAGS).toEqual([...CLAUDE_REQUIRED_FLAGS]);
    expect(fake.OPTIONAL_FLAGS).toEqual([...CLAUDE_OPTIONAL_FLAGS]);
    expect([...fake.SHORT_VALUE_ALIASES].sort()).toEqual([...CLAUDE_SHORT_VALUE_ALIASES].sort());
  });

  it("--help lists every probed flag, the real short aliases, and drops FAKE_CLAUDE_WITHOUT", () => {
    const run = (env: NodeJS.ProcessEnv = {}) => runTool(process.execPath, [FAKE_CLAUDE_MJS, "--help"], { env: { ...process.env, ...env }, timeoutMs: SPAWN_TIMEOUT_MS });
    const help = run();
    expect(help.status).toBe(0);
    const flags = helpFlags(help.stdout);
    for (const f of [...CLAUDE_REQUIRED_FLAGS, ...CLAUDE_OPTIONAL_FLAGS]) expect(flags).toContain(f);

    // The short aliases, read as the real help shows them.
    const valued = new Set<string>();
    const shortOf = new Map<string, string>();
    for (const line of help.stdout.split("\n")) {
      const m = /^ {0,4}(-[A-Za-z]), (--[A-Za-z0-9-]+)(?: +([<[])[^>\]]*[>\]])?/.exec(line);
      if (m === null) continue;
      shortOf.set(m[2], m[1]);
      if (m[3] !== undefined) valued.add(m[1]);
    }
    expect([...valued].sort()).toEqual([...CLAUDE_SHORT_VALUE_ALIASES].sort());
    expect(shortOf.get("--print")).toBe("-p");
    for (const [long, short] of shortOf) if (Object.hasOwn(CLAUDE_REFUSED_ARGS, long)) expect(Object.hasOwn(CLAUDE_REFUSED_ARGS, short)).toBe(true);

    const without = helpFlags(run({ FAKE_CLAUDE_WITHOUT: "--strict-mcp-config,--append-system-prompt-file" }).stdout);
    expect(without).not.toContain("--strict-mcp-config");
    expect(without).not.toContain("--append-system-prompt-file");
    expect(without).toContain("--mcp-config");
  });

  it("plugin validate --help exits 0; plugin validate <dir> reports errors on stdout", () => {
    const run = (args: string[]) => runTool(process.execPath, [FAKE_CLAUDE_MJS, ...args], { timeoutMs: SPAWN_TIMEOUT_MS });
    expect(run(["plugin", "validate", "--help"]).status).toBe(0);
    const dir = outsideDir();
    const bad = run(["plugin", "validate", dir]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("❯ plugin.json");
    expect(bad.stderr).toBe("");
    fs.mkdirSync(path.join(dir, ".claude-plugin"));
    fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), '{"name":"p"}');
    expect(run(["plugin", "validate", dir]).status).toBe(0);
  });
});

describe("writeSecretFile", () => {
  const reader = (env: Record<string, string>): SecretReader => ({ env: (n) => env[n], keychain: () => undefined });

  it("renders every reference into a new 0600 file in a 0700 dir", () => {
    const dir = path.join(outsideDir(), "home");
    const file = path.join(dir, "s.json");
    writeSecretFile(file, { mcpServers: { a: { command: "x", args: ["--k", "${K}"], env: { T: "Bearer ${K}" } } } }, reader({ K: "v1" }));
    // Windows has no POSIX modes (a file reads back 0666); the content and O_EXCL checks still run there.
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ mcpServers: { a: { command: "x", args: ["--k", "v1"], env: { T: "Bearer v1" } } } });
    // O_EXCL: an existing file is never overwritten.
    expect(() => writeSecretFile(file, {}, reader({}))).toThrow();
  });

  it("a missing reference throws before anything is written, naming every missing reference", () => {
    const file = path.join(outsideDir(), "s.json");
    let err: unknown;
    try {
      writeSecretFile(file, { mcpServers: { a: { env: { A: "${HAS}", B: "${GONE_1}" }, args: ["${keychain:svc/acct}"] } } }, reader({ HAS: "v" }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MissingSecretError);
    expect((err as MissingSecretError).refs.sort()).toEqual(["${GONE_1}", "${keychain:svc/acct}"]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each([
    ["https://api.example.test/mcp", true],
    ["http://localhost:8080/mcp", true],
    ["http://127.0.0.1/mcp", true],
    ["http://localhost", true],
    ["http://example.test/mcp", false],
    ["http://localhost.example.test/mcp", false],
    ["http://127.0.0.1.example.test/", false],
    ["ftp://api.example.test/", false],
  ])("a remote url after resolution: %s allowed=%s", (url, allowed) => {
    const file = path.join(outsideDir(), "s.json");
    const write = () => writeSecretFile(file, { mcpServers: { api: { type: "http", url: "${U}", headers: { Authorization: "Bearer ${K}" } } } }, reader({ U: url, K: "kv" }));
    if (allowed) {
      write();
      expect(fs.existsSync(file)).toBe(true);
    } else {
      expect(write).toThrow(InsecureUrlError);
      // The message names the server, never the url (it may carry a secret).
      expect(() => write()).toThrow(/'api'/);
      try {
        write();
      } catch (e) {
        expect((e as Error).message).not.toContain(url);
      }
      expect(fs.existsSync(file)).toBe(false);
    }
  });
});

describe("resolveSecretEnv", () => {
  const reader = (env: Record<string, string>): SecretReader => ({ env: (n) => env[n], keychain: (s, a) => env[`${s}/${a ?? ""}`] });

  it("resolves each template into a value, in memory", () => {
    const out = resolveSecretEnv({ env: { A: "${K}", B: "pre-${keychain:svc/me}" }, urls: {} }, reader({ K: "v1", "svc/me": "v2" }));
    expect(out).toEqual({ A: "v1", B: "pre-v2" });
  });

  it("a missing reference throws MissingSecretError naming each, and no value", () => {
    let err: unknown;
    try {
      resolveSecretEnv({ env: { A: "${HAS}", B: "${GONE_1}", C: "${GONE_2}" }, urls: {} }, reader({ HAS: "topsecretvalue" }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MissingSecretError);
    expect((err as MissingSecretError).refs.sort()).toEqual(["${GONE_1}", "${GONE_2}"]);
    expect((err as Error).message).not.toContain("topsecretvalue");
  });

  it("a remote url that isn't https is refused, naming the server and never the url", () => {
    const run = (url: string) => resolveSecretEnv({ env: { T: "${K}" }, urls: { api: url } }, reader({ K: "kv" }));
    expect(run("https://api.example.test/mcp")).toEqual({ T: "kv" });
    expect(run("http://127.0.0.1:9/mcp")).toEqual({ T: "kv" });
    expect(() => run("http://api.example.test/mcp")).toThrow(InsecureUrlError);
    expect(() => run("http://api.example.test/mcp")).toThrow(/'api'/);
    expect(() => run("http://api.example.test/mcp")).not.toThrow(/api\.example\.test/);
  });
});

describe("session records", () => {
  const rec = (id: string, cwd: string, launchedAt: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
    id,
    suit: "s",
    harness: "claude",
    cwd,
    launchedAt,
    artifactKey: "a".repeat(64),
    ...over,
  });

  it("records atomically, reads back by id, and lists a cwd's sessions latest first", () => {
    const cwd = outsideDir();
    recordSession(rec("one", cwd, "2026-12-01T00:00:00.000Z"));
    recordSession(rec("two", cwd, "2026-12-03T00:00:00.000Z", { pid: 42 }));
    recordSession(rec("three", outsideDir(), "2026-12-04T00:00:00.000Z"));
    expect(sessionById("two")).toEqual(rec("two", cwd, "2026-12-03T00:00:00.000Z", { pid: 42 }));
    expect(sessionById("nope")).toBeUndefined();
    expect(sessionsFor(cwd).map((r) => r.id)).toEqual(["two", "one"]);
    expect(latestSessionFor(cwd)?.id).toBe("two");
    expect(latestSessionFor(outsideDir())).toBeUndefined();
    // No temp file stays behind.
    expect(fs.readdirSync(path.join(strongsuitHome(), "sessions")).sort()).toEqual(["one.json", "three.json", "two.json"]);
  });

  it("an id that isn't a plain name is refused", () => {
    expect(() => recordSession(rec("../x", outsideDir(), "2026-12-01T00:00:00.000Z"))).toThrow();
    expect(sessionById("../x")).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("launchSuit", () => {
  it(
    "launches claude with the compiled flags, the caller's args and a session id",
    async () => {
      syntheticClaudeHome({});
      const repo = outsideDir();
      const { logFile, restore } = withFakeClaudeOnPath();
      await reviewedLocal("s", "skills: [a]\n", { a: "x" });
      const out = await launchSuit({ spec: "s", cwd: repo, args: ["hi"], print: () => {} }, timedSpawn);
      restore();
      const call = JSON.parse(fs.readFileSync(logFile, "utf8").trim());
      expect(out).toEqual({ kind: "exited", code: 0 });
      expect(call.argv.indexOf("hi")).toBeGreaterThan(-1);
      expect(call.argv.indexOf("hi")).toBeLessThan(call.argv.indexOf("--session-id"));
      expect(call.argv).toContain("--settings");
      expect(call.argv).toContain("--plugin-dir");
      const id = call.argv[call.argv.indexOf("--session-id") + 1];
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(call.env).toEqual({ STRONGSUIT_SESSION_ID: id, STRONGSUIT_SUIT: "s" });
      expect(call.cwd).toBe(fs.realpathSync(repo));

      // The record names the session; the pid is cleared after exit.
      const r = sessionById(id)!;
      expect(r).toMatchObject({ id, suit: "s", harness: "claude", cwd: repo });
      expect(r.artifactKey).toMatch(/^[0-9a-f]{64}$/);
      expect(r.pid).toBeUndefined();
      expect(fs.statSync(path.join(strongsuitHome(), "sessions", id)).mode & 0o777).toBe(0o700);
    },
    T,
  );

  it(
    "records pidStartedAt with each pid, and keeps a suit renamed while it ran",
    async () => {
      syntheticClaudeHome({});
      withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      const seen: SessionRecord[] = [];
      const renamedMidRun = ((_cmd: string, _args: readonly string[], opts: SpawnOptions) => {
        const id = fs.readdirSync(sessionsDir()).find((n) => n.endsWith(".json"))!.slice(0, -5);
        seen.push(sessionById(id)!);
        setImmediate(() => {
          seen.push(sessionById(id)!);
          recordSession({ ...sessionById(id)!, suit: "renamed" });
        });
        return timedSpawn(process.execPath, ["-e", "setTimeout(() => {}, 500)"], opts);
      }) as unknown as typeof spawn;
      await launchSuit({ spec: "s", cwd: outsideDir(), args: [], print: () => {} }, renamedMidRun);
      expect(seen[0]).toMatchObject({ pid: process.pid, pidStartedAt: processStart(process.pid) });
      expect(seen[1]!.pid).not.toBe(process.pid);
      expect(seen[1]!.pidStartedAt).toEqual(expect.any(String));
      const after = sessionById(seen[0]!.id)!;
      expect(after.suit).toBe("renamed");
      expect(after.pid).toBeUndefined();
      expect(after.pidStartedAt).toBeUndefined();
    },
    T,
  );

  it(
    "forwards the exit code",
    async () => {
      syntheticClaudeHome({});
      withFakeClaudeOnPath();
      withEnv({ FAKE_CLAUDE_EXIT: "3" });
      await reviewedLocal("s", "", {});
      expect(await launch({ spec: "s", cwd: outsideDir() })).toEqual({ kind: "exited", code: 3 });
    },
    T,
  );

  it(
    "a signal gives 128 + n, and the secret file is still removed",
    async () => {
      syntheticClaudeHome({});
      withFakeClaudeOnPath();
      withEnv({ API_TOKEN: "t0k", FIXTURE_ENV_NAMES: "TOKEN" });
      await reviewedLocal("s", SECRET_SUIT, {});
      const killsItself = ((_cmd: string, _args: readonly string[], opts: SpawnOptions) =>
        timedSpawn(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], opts)) as unknown as typeof spawn;
      expect(await launch({ spec: "s", cwd: outsideDir() }, killsItself)).toEqual({ kind: "exited", code: 143 });
      expect(leftSecretFiles()).toEqual([]);
    },
    T,
  );

  it(
    "a secret reaches only its server, through a 0600 file that is gone afterwards (Review Focus 5)",
    async () => {
      syntheticClaudeHome({});
      const { logFile, markers } = withFakeClaudeOnPath();
      withEnv({ API_TOKEN: "t0k", FIXTURE_ENV_NAMES: "TOKEN", TOKEN: undefined });
      await reviewedLocal("s", SECRET_SUIT, {});
      const banner: string[] = [];
      const out = await launch({ spec: "s", cwd: outsideDir(), print: (l) => banner.push(l) });
      expect(out).toEqual({ kind: "exited", code: 0 });

      const marks = logLines(markers);
      expect(marks.map((m) => m.name).sort()).toEqual(["pub", "sec"]);
      expect(marks.find((m) => m.name === "sec")!.envHashes).toEqual({ TOKEN: sha256("t0k") });
      expect(marks.find((m) => m.name === "pub")!.envHashes).toEqual({});

      const [call] = logLines(logFile);
      expect(call.mcpConfigs).toHaveLength(2);
      const secret = call.mcpConfigs[1];
      expect(secret.mode).toBe(0o600);
      expect(path.basename(secret.path)).toMatch(/^claude-mcp-secret\.[0-9a-f]{8}\.json$/);
      expect(fs.existsSync(secret.path)).toBe(false);
      expect(leftSecretFiles()).toEqual([]);

      for (const text of [fs.readFileSync(logFile, "utf8"), fs.readFileSync(markers, "utf8"), banner.join("\n"), JSON.stringify(call.argv)]) {
        expect(text).not.toContain("t0k");
      }
    },
    T,
  );

  it(
    "a missing secret or a non-https URL never spawns",
    async () => {
      syntheticClaudeHome({});
      const { logFile, markers } = withFakeClaudeOnPath();
      withEnv({ API_URL: "http://example.test/mcp", API_TOKEN: "t0k", NO_SUCH_SECRET_X: undefined });
      await reviewedLocal("m", `mcp:\n  sec: {command: '${FIXTURE_SERVER_MJS}', args: [sec], env: {TOKEN: '\${NO_SUCH_SECRET_X}'}}\n`, {});
      await reviewedLocal("h", "mcp:\n  api: {type: http, url: '${API_URL}', headers: {Authorization: 'Bearer ${API_TOKEN}'}}\n", {});
      let spawned = 0;
      const counting = ((...a: Parameters<typeof spawn>) => {
        spawned++;
        return (timedSpawn as (...x: unknown[]) => ChildProcess)(...a);
      }) as unknown as typeof spawn;

      const missing = await launch({ spec: "m", cwd: outsideDir() }, counting);
      expect(missing).toMatchObject({ kind: "not-launched", reason: "invalid" });
      expect(missing.kind === "not-launched" && missing.details).toEqual([new MissingSecretError(["\${NO_SUCH_SECRET_X}"]).message]);

      const insecure = await launch({ spec: "h", cwd: outsideDir() }, counting);
      expect(insecure).toMatchObject({ kind: "not-launched", reason: "invalid" });
      const why = insecure.kind === "not-launched" ? insecure.details.join("\n") : "";
      expect(insecure.kind === "not-launched" && insecure.details).toEqual([new InsecureUrlError("api").message]);
      expect(why).not.toContain("example.test");

      expect(spawned).toBe(0);
      expect(fs.readFileSync(logFile, "utf8")).toBe("");
      expect(fs.readFileSync(markers, "utf8")).toBe("");
      expect(leftSecretFiles()).toEqual([]);
      // No session was recorded.
      const dir = path.join(strongsuitHome(), "sessions");
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    },
    T,
  );

  it(
    "the secret file is removed when spawn fails",
    async () => {
      syntheticClaudeHome({});
      withFakeClaudeOnPath();
      withEnv({ API_TOKEN: "t0k" });
      await reviewedLocal("s", SECRET_SUIT, {});
      let seen: { path: string; mode: number } | undefined;
      const failing = ((_cmd: string, args: readonly string[]) => {
        const p = args[args.lastIndexOf("--mcp-config") + 1];
        seen = { path: p, mode: fs.statSync(p).mode & 0o777 };
        const child = new EventEmitter() as ChildProcess;
        process.nextTick(() => child.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" })));
        return child;
      }) as unknown as typeof spawn;
      await expect(launch({ spec: "s", cwd: outsideDir() }, failing)).rejects.toThrow("ENOENT");
      expect(seen?.mode).toBe(0o600);
      expect(fs.existsSync(seen!.path)).toBe(false);
      expect(leftSecretFiles()).toEqual([]);
      // A new session that never ran leaves no record and no home (R41).
      expect(fs.readdirSync(path.join(strongsuitHome(), "sessions"))).toEqual([]);
    },
    T,
  );

  it(
    "SIGTERM on the launcher reaches claude; then the secret file is gone and the handlers are off (R41)",
    async () => {
      syntheticClaudeHome({});
      withFakeClaudeOnPath();
      withEnv({ API_TOKEN: "t0k" });
      await reviewedLocal("s", SECRET_SUIT, {});
      const dir = outsideDir();
      const ready = path.join(dir, "ready");
      const got = path.join(dir, "got");
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      const before = signals.map((s) => process.listenerCount(s));
      let secret: string | undefined;
      let launcherPid: number | undefined;
      const waits = ((_cmd: string, args: readonly string[], opts: SpawnOptions) => {
        secret = args[args.lastIndexOf("--mcp-config") + 1];
        launcherPid = sessionsFor(opts.cwd as string)[0]?.pid;
        const script = [
          'const fs = require("node:fs");',
          `process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(got)}, "TERM"); process.exit(0); });`,
          `fs.writeFileSync(${JSON.stringify(ready)}, "");`,
          "setInterval(() => {}, 1000);",
        ].join("\n");
        return timedSpawn(process.execPath, ["-e", script], opts);
      }) as unknown as typeof spawn;

      const running = launch({ spec: "s", cwd: outsideDir() }, waits);
      for (let i = 0; i < 200 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
      expect(fs.existsSync(ready)).toBe(true);
      expect(signals.map((s) => process.listenerCount(s))).toEqual(before.map((n) => n + 1));
      // The launcher's pid is in the record from its first write.
      expect(launcherPid).toBe(process.pid);
      expect(fs.existsSync(secret!)).toBe(true);

      process.emit("SIGTERM", "SIGTERM");
      expect(await running).toEqual({ kind: "exited", code: 0 });
      expect(fs.readFileSync(got, "utf8")).toBe("TERM");
      expect(fs.existsSync(secret!)).toBe(false);
      expect(leftSecretFiles()).toEqual([]);
      expect(signals.map((s) => process.listenerCount(s))).toEqual(before);
    },
    T,
  );

  it(
    "a signal the guard caught before the spawn stops the launch: nothing spawns, nothing stays (R41)",
    async () => {
      syntheticClaudeHome({});
      withFakeClaudeOnPath();
      withEnv({ API_TOKEN: "t0k" });
      await reviewedLocal("s", SECRET_SUIT, {});
      const before = process.listenerCount("SIGHUP");
      let spawned = 0;
      const counting = ((...a: Parameters<typeof spawn>) => {
        spawned++;
        return (timedSpawn as (...x: unknown[]) => ChildProcess)(...a);
      }) as unknown as typeof spawn;
      let sent = false;
      // The banner is printed after the secret file is written, before the spawn.
      const hangUp = (): void => {
        if (sent) return;
        sent = true;
        expect(leftSecretFiles()).toHaveLength(1);
        process.emit("SIGHUP", "SIGHUP");
      };
      const out = await launch({ spec: "s", cwd: outsideDir(), print: hangUp }, counting);
      expect(out).toEqual({ kind: "exited", code: 128 + 1 });
      expect(spawned).toBe(0);
      expect(leftSecretFiles()).toEqual([]);
      expect(fs.readdirSync(path.join(strongsuitHome(), "sessions"))).toEqual([]);
      expect(process.listenerCount("SIGHUP")).toBe(before);
    },
    T,
  );

  it(
    "a signal caught before the spawn of a resume keeps the record and clears the launcher pid",
    async () => {
      syntheticClaudeHome({});
      const repo = outsideDir();
      withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      await launch({ spec: "s", cwd: repo });
      const first = latestSessionFor(repo)!;
      let spawned = 0;
      const counting = ((...a: Parameters<typeof spawn>) => {
        spawned++;
        return (timedSpawn as (...x: unknown[]) => ChildProcess)(...a);
      }) as unknown as typeof spawn;
      let sent = false;
      const hangUp = (): void => {
        if (sent) return;
        sent = true;
        expect(sessionById(first.id)!.pid).toBe(process.pid);
        process.emit("SIGHUP", "SIGHUP");
      };
      const out = await launch({ spec: "s", cwd: repo, resumeId: first.id, print: hangUp }, counting);
      expect(out).toEqual({ kind: "exited", code: 129 });
      expect(spawned).toBe(0);
      const rec = sessionById(first.id)!;
      expect(rec).toMatchObject({ id: first.id, suit: "s" });
      expect(rec.pid).toBeUndefined();
      expect(fs.existsSync(path.join(strongsuitHome(), "sessions", first.id))).toBe(true);
    },
    T,
  );

  it(
    "the banner names own-config items and the tested note",
    async () => {
      syntheticClaudeHome({
        ".claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } }),
        ".claude/skills/mine/SKILL.md": "---\nname: mine\ndescription: d\n---\n",
      });
      withFakeClaudeOnPath();
      withEnv({ FAKE_CLAUDE_VERSION: "2.1.340" });
      await reviewedLocal("s", "skills: [a]\n", { a: "x" });
      const banner: string[] = [];
      const out = await launch({ spec: "s", cwd: outsideDir(), print: (l) => banner.push(l) });
      expect(out).toEqual({ kind: "exited", code: 0 });
      expect(banner[0]).toMatch(/^wearing s@[0-9a-f]{8} · claude 2\.1\.340 · \+1 skills \+0 MCP · ~\d+(\.\d)?k? tok$/);
      expect(banner).toContain("hidden from your Claude config: 1 skills, 0 MCP servers");
      expect(banner).toContain("also active from your claude config: hooks: 'Stop #1 (command)'");
      expect(banner).toContain("checked on 2.1.336, running 2.1.340");
    },
    T,
  );

  it(
    "resume reuses the session's suit and passes --resume",
    async () => {
      syntheticClaudeHome({});
      const repo = outsideDir();
      const { logFile } = withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      await launch({ spec: "s", cwd: repo });
      const first = latestSessionFor(repo)!;
      expect(first.suit).toBe("s");

      const out = await launch({ spec: first.suit, cwd: repo, resumeId: first.id });
      expect(out).toEqual({ kind: "exited", code: 0 });
      const [, second] = logLines(logFile);
      expect(second.argv.slice(-2)).toEqual(["--resume", first.id]);
      expect(second.argv).not.toContain("--session-id");
      expect(second.env.STRONGSUIT_SESSION_ID).toBe(first.id);
      expect(sessionsFor(repo).map((r) => r.id)).toEqual([first.id]);
      expect(sessionById(first.id)).toMatchObject({ id: first.id, suit: "s" });
    },
    T,
  );

  it(
    "a refused argument or an unreviewed suit is not launched",
    async () => {
      syntheticClaudeHome({});
      const { logFile } = withFakeClaudeOnPath();
      await reviewedLocal("s", "", {});
      expect(await launch({ spec: "s", cwd: outsideDir(), args: ["--bare"] })).toMatchObject({ kind: "not-launched", reason: "blocked" });
      expect(await launch({ spec: "ghost", cwd: outsideDir() })).toMatchObject({ kind: "not-launched", reason: "needs-review", suits: ["ghost"] });
      expect(fs.readFileSync(logFile, "utf8")).toBe("");
    },
    T,
  );

  it(
    "claude missing from PATH is blocked, naming why",
    async () => {
      syntheticClaudeHome({});
      await reviewedLocal("s", "", {});
      withEnv({ PATH: outsideDir() });
      expect(await launch({ spec: "s", cwd: outsideDir() })).toEqual({
        kind: "not-launched",
        reason: "blocked",
        details: ["claude isn't runnable: no claude on PATH"],
      });
    },
    T,
  );
});
