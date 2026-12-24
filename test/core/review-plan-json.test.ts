/**
 * `suit review <suit> --plan`: the review plan as JSON. It decides what may
 * run on the owner's machine, so it must list what approval would cover,
 * change nothing, show env and header values as `suit review` does, and never
 * print a literal secret.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { stagingDir, strongsuitHome } from "../../src/core/home.js";
import { commitSuitLock, readLockV2, recordLocalOrigin, recordRemoteOrigin } from "../../src/core/lock.js";
import type { ReviewPlanJson } from "../../src/core/review/plan-json.js";
import { escapeText, planOfSnapshot } from "../../src/core/review/plan.js";
import { reviewSuit } from "../../src/core/review/review-suit.js";
import { loadSnapshot, publishSnapshot } from "../../src/core/snapshot.js";
import { stageSuit } from "../../src/core/stage.js";
import { treeHash, walkTree } from "../../src/core/tree.js";
import { fakeResolver, FIXTURE_SERVER_MJS, reviewedLocal, runCli, syntheticClaudeHome, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

useTempHome();
beforeEach(() => {
  syntheticClaudeHome({});
});

const server = (n: string, more = ""): string => `  ${n}: {command: '${FIXTURE_SERVER_MJS}', args: [${n}]${more}}\n`;

function local(name: string, body: string): void {
  writeSuit(name, `version: 2\nname: ${name}\n${body}`);
  recordLocalOrigin(name, "suit new");
}

async function plan(name = "s"): Promise<ReviewPlanJson & { raw: string }> {
  const r = await runCli(["review", name, "--plan"]);
  expect(r.code, r.stdout + r.stderr).toBe(0);
  expect(r.stdout.trim().split("\n")).toHaveLength(1);
  return { ...(JSON.parse(r.stdout) as ReviewPlanJson), raw: r.stdout };
}

/** Every file under the home except the package cache, with its bytes. */
function homeBytes(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (p === path.join(strongsuitHome(), "cache")) continue;
      if (e.isDirectory()) walk(p);
      else out[path.relative(strongsuitHome(), p)] = e.isSymbolicLink() ? fs.readlinkSync(p) : fs.readFileSync(p).toString("base64");
    }
  };
  walk(strongsuitHome());
  return out;
}

const stages = (): string[] => (fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : []);
const keys = (l: { key: string }[]): string[] => l.map((e) => e.key);
const find = (p: ReviewPlanJson, key: string) => [...p.waiting, ...p.automatic].find((e) => e.key === key)!;

describe("suit review --plan", () => {
  it("plan changes neither lock nor snapshots", async () => {
    await reviewedLocal("s", `skills: [a]\nmcp:\n${server("one")}`, { a: "first" });
    writeLibraryFile("skills", "a", { "SKILL.md": "second" });
    writeSuit("s", `version: 2\nname: s\nskills: [a]\nmcp:\n${server("one")}${server("two")}`);
    const before = homeBytes();
    const p = await plan();
    expect(p).toMatchObject({ state: "ok", suit: "s", origin: "local", parentsFirst: [], blockers: [], leftOut: [] });
    expect(keys(p.waiting)).toEqual(["mcp:two"]);
    expect(keys(p.automatic)).toEqual(["skills:a"]);
    expect(find(p, "skills:a")).toMatchObject({ change: "changed", optional: true });
    expect(find(p, "skills:a").previousText).toContain("| first");
    expect(homeBytes()).toEqual(before);
    expect(stages()).toEqual([]);
  });

  it("an edited MCP command has text and previousText", async () => {
    await reviewedLocal("s", `mcp:\n${server("one")}`, {});
    writeSuit("s", `version: 2\nname: s\nmcp:\n  one: {command: '${FIXTURE_SERVER_MJS}', args: [edited]}\n`);
    const e = find(await plan(), "mcp:one");
    expect(e).toMatchObject({ type: "mcp", change: "changed", risk: "orange", optional: true });
    expect(e.text).toContain('"edited"');
    expect(e.previousText).toContain('"one"');
    expect(e.previousText).not.toContain('"edited"');
  });

  it("permissions and required hooks are not optional", async () => {
    local("s", "permissions: {shell: allow}\nhooks:\n  - {event: stop, command: 'true'}\n  - {event: stop, command: 'false', optional: true}\n");
    const p = await plan();
    expect(find(p, "permissions")).toMatchObject({ optional: false, change: "new" });
    const hooks = p.waiting.filter((e) => e.type === "hook");
    expect(hooks.map((h) => h.optional).sort()).toEqual([false, true]);
  });

  it("a skill with a shell script is marked", async () => {
    writeLibraryFile("skills", "sh", { "SKILL.md": "x", "run.sh": "echo hi" });
    writeLibraryFile("skills", "bang", { "SKILL.md": "x", tool: "#!/bin/sh\necho hi" });
    writeLibraryFile("skills", "exec", { "SKILL.md": "x", tool: "echo hi" });
    fs.chmodSync(path.join(strongsuitHome(), "library", "skills", "exec", "tool"), 0o755);
    writeLibraryFile("skills", "md", { "SKILL.md": "x" });
    local("s", "skills: [sh, bang, exec, md]\n");
    const p = await plan();
    // Windows has no exec bit, so a mode alone marks nothing there.
    const byMode = process.platform === "win32" ? [] : ["skills:exec"];
    expect(p.automatic.filter((e) => e.hasScripts === true).map((e) => e.key)).toEqual(["skills:sh", "skills:bang", ...byMode]);
    expect(find(p, "skills:md")).not.toHaveProperty("hasScripts");
  });

  it("a literal token in a required hook is a blocker and its value is not printed", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    local("s", `hooks:\n  - {event: stop, command: 'GITHUB_TOKEN=${token} true'}\n`);
    const p = await plan();
    expect(keys(p.blockers)).toEqual([expect.stringMatching(/^hook:/)]);
    expect(p.waiting).toEqual([]);
    expect(p.raw).not.toContain(token);
  });

  it("shows a new and a changed env and header value in full, in text and previousText", async () => {
    const body = (v: string): string =>
      `mcp:\n${server("one", `, env: {PLAIN: env-${v}, REF: '\${HOME}'}`)}  web: {type: http, url: 'https://example.com/mcp', headers: {X-A: header-${v}}}\n` +
      `x-codex:\n  shell_environment_policy: {set: {K: codex-${v}}}\n  mcp_servers: {extra: {http_headers: {X-B: xheader-${v}}}}\n`;
    const values: [string, string, string][] = [
      ["mcp:one", "PLAIN", "env"],
      ["mcp:web", "X-A", "header"],
      ["x:codex", "K", "codex"],
      ["x:codex", "X-B", "xheader"],
    ];
    local("s", body("old"));
    const first = await plan();
    for (const [key, name, v] of values) expect(find(first, key).text).toContain(`"${name}": "${v}-old"`);
    await reviewSuit("s", { interactive: true, confirmBatch: async () => true, print: () => {} });
    writeSuit("s", `version: 2\nname: s\n${body("new")}`);
    const p = await plan();
    for (const [key, name, v] of values) {
      expect(find(p, key).text).toContain(`"${name}": "${v}-new"`);
      expect(find(p, key).previousText).toContain(`"${name}": "${v}-old"`);
    }
    expect(find(p, "mcp:one").text).toContain('"REF": "${HOME}"');
    expect(p.raw).not.toContain("<hidden");
    expect(p.warnings.join("\n")).not.toContain("hidden");
  });

  it("shows the value a left-out reason quotes", async () => {
    const inCache = path.join(strongsuitHome(), "cache", "plain-value");
    local("s", `mcp:\n${server("one", `, env: {P: '${inCache}'}`)}`);
    expect((await plan()).leftOut).toEqual([{ key: "mcp:one", reason: expect.stringContaining(`env P '${escapeText(inCache)}'`) }]);
  });

  it("never prints a literal secret in an env or header value", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const clean = `mcp:\n${server("one", ", env: {PLAIN: kept}")}  web: {type: http, url: 'https://example.com/mcp', headers: {X-A: kept}}\n`;
    await reviewedLocal("s", clean, {});
    writeSuit(
      "s",
      `version: 2\nname: s\nmcp:\n${server("one", `, env: {PLAIN: ${token}}`)}  web: {type: http, url: 'https://example.com/mcp', headers: {X-A: ${token}}}\n`,
    );
    const p = await plan();
    expect(keys(p.leftOut)).toEqual(["mcp:one", "mcp:web"]);
    expect(p.raw).not.toContain(token);
  });

  /**
   * Publishes and pins, for `s`, a snapshot holding `token` in an MCP server,
   * an x-block and a skill file: one approved when less was recognised.
   */
  async function approvedWithToken(token: string): Promise<void> {
    await reviewedLocal("s", "", {});
    writeLibraryFile("skills", "a", { "SKILL.md": "body" });
    writeSuit(
      "s",
      `version: 2\nname: s\nskills: [a]\nmcp:\n${server("one", ", env: {PLAIN: kept}")}  web: {type: http, url: 'https://example.com/mcp', headers: {X-A: kept}}\n` +
        `x-codex:\n  shell_environment_policy: {set: {K: kept}}\n`,
    );
    const stage = await stageSuit("s", { kind: "library" }, "local", fakeResolver);
    const manifest = JSON.parse(JSON.stringify(stage.manifest).replaceAll('"kept"', JSON.stringify(token))) as typeof stage.manifest;
    const tree = stage.trees["skills:a"];
    fs.writeFileSync(path.join(tree.root, "SKILL.md"), `use ${token} here`);
    tree.entries = walkTree(tree.root);
    tree.hash = treeHash(tree.entries);
    const { hookIds, xHookIds, deps, inactive, sourceManifestHash } = stage;
    const ref = publishSnapshot(stage, { manifest, hookIds, xHookIds, deps, inactive, sourceManifestHash }, ["skills:a"]);
    const items = Object.fromEntries(
      planOfSnapshot(loadSnapshot(ref)).map((i) => [i.key, { hash: i.hash, restriction: i.restriction, approvedAt: "2026-01-01T00:00:00Z", via: "prompt" as const }]),
    );
    const read = readLockV2();
    if (read.state !== "ok") throw new Error("no lock");
    const { revision, ...entry } = read.lock.suits.s;
    commitSuitLock("s", revision, { ...entry, items, snapshot: ref });
  }
  const OLD = `ghp_${"z9Y8".repeat(9)}`;
  const HOLDING = ["mcp:one", "mcp:web", "x:codex", "skills:a"];

  it("redacts a literal secret in the previousText of a changed item", async () => {
    await approvedWithToken(OLD);
    writeLibraryFile("skills", "a", { "SKILL.md": "new body" });
    writeSuit(
      "s",
      `version: 2\nname: s\nskills: [a]\nmcp:\n${server("one", ", env: {PLAIN: now}")}  web: {type: http, url: 'https://example.com/mcp', headers: {X-A: now}}\n` +
        `x-codex:\n  shell_environment_policy: {set: {K: now}}\n`,
    );
    const p = await plan();
    for (const key of HOLDING) {
      expect(find(p, key)).toMatchObject({ change: "changed" });
      expect(find(p, key).previousText, key).toMatch(/<redacted>|<token>/);
    }
    expect(p.raw).not.toContain(OLD);
    expect(p.raw).not.toContain("z9Y8");
  });

  it("redacts a literal secret in the text of a removed item", async () => {
    await approvedWithToken(OLD);
    writeSuit("s", "version: 2\nname: s\n");
    const p = await plan();
    for (const key of HOLDING) {
      expect(find(p, key)).toMatchObject({ change: "removed" });
      expect(find(p, key).text, key).toMatch(/<redacted>|<token>/);
    }
    expect(p.raw).not.toContain(OLD);
    expect(p.raw).not.toContain("z9Y8");
  });

  it("lists a removed item with what was approved, values shown", async () => {
    await reviewedLocal("s", `mcp:\n${server("one", ", env: {PLAIN: env-value}")}`, {});
    writeSuit("s", "version: 2\nname: s\n");
    const p = await plan();
    expect(find(p, "mcp:one")).toMatchObject({ change: "removed", optional: true });
    expect(keys(p.automatic)).toEqual(["mcp:one"]);
    expect(find(p, "mcp:one").text).toContain('"PLAIN": "env-value"');
  });

  it("an item refused before is waiting again, and a missing component is left out", async () => {
    local("s", `skills: [gone]\nmcp:\n${server("one")}`);
    expect((await runCli(["review", "s"], { tty: true, answers: [false] })).code).toBe(0);
    const p = await plan();
    expect(find(p, "mcp:one")).toMatchObject({ change: "new", refusedBefore: true });
    expect(p.leftOut).toEqual([{ key: "skills:gone", reason: "not in library" }]);
  });

  it("every file of a remote suit waits", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    writeSuit("s", "version: 2\nname: s\nskills: [a]\n");
    recordRemoteOrigin("s", "github:x/y");
    const p = await plan();
    expect(p.origin).toBe("remote");
    expect(keys(p.waiting)).toEqual(["skills:a"]);
    expect(p.automatic).toEqual([]);
  });

  it("names the extended suits that aren't current, base first", async () => {
    await reviewedLocal("done", "", {});
    local("base", "extends: [done]\n");
    local("mid", "extends: [base]\n");
    local("s", "extends: [mid]\n");
    expect((await plan()).parentsFirst).toEqual(["base", "mid"]);
    expect(stages()).toEqual([]);
  });

  it("the fingerprint is stable across two plans and changes with one byte of a skill", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "first" });
    local("s", `skills: [a]\nmcp:\n${server("one")}`);
    const first = await plan();
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect((await plan()).fingerprint).toBe(first.fingerprint);
    writeLibraryFile("skills", "a", { "SKILL.md": "firsT" });
    expect((await plan()).fingerprint).not.toBe(first.fingerprint);
  });

  it("every error is one error document with exit 1", async () => {
    local("s", "mcp: [not, a, map]\n");
    for (const argv of [
      ["review", "s", "--plan"],
      ["review", "nosuch", "--plan"],
      ["review", "--plan"],
      ["review", "s", "--plan", "--yes"],
      ["review", "s", "--plan", "--update"],
      ["review", "s", "--plan", "--allow-young-deps", "--json"],
    ]) {
      const r = await runCli(argv);
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.stdout.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(r.stdout)).toMatchObject({ state: "error", message: expect.any(String) });
    }
    expect(stages()).toEqual([]);
  });

  it("an error after staging leaves no stage behind", async () => {
    local("s", `mcp:\n${server("one")}`);
    const r = await runCli(["review", "s", "--plan"], {
      resolver: {
        resolve: () => {
          throw new Error("boom");
        },
      },
    });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: "boom" });
    expect(stages()).toEqual([]);
  });

  // Windows has no SIGTERM to deliver: kill() ends the process at once.
  it.skipIf(process.platform === "win32")("SIGTERM leaves no stage behind", async () => {
    local("s", `mcp:\n${server("one")}`);
    const worker = fileURLToPath(new URL("./fixtures/plan-worker.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", worker], { stdio: ["ignore", "pipe", "pipe"] });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    const exit = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      let stderr = "";
      child.stderr.on("data", (d) => {
        stderr += String(d);
        if (stderr.includes("staging")) resolve();
      });
      child.on("exit", () => reject(new Error(`worker exited early: ${stderr}`)));
    });
    expect(stages()).toHaveLength(1);
    child.kill("SIGTERM");
    expect(await exit).toBe(143);
    expect(stages()).toEqual([]);
    expect(stdout).toBe("");
  }, 30_000);

  it.skipIf(process.platform === "win32").each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("%s that arrives during synchronous work is not swallowed", async (signal, code) => {
    local("s", `mcp:\n${server("one")}`);
    const worker = fileURLToPath(new URL("./fixtures/plan-worker.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", worker, "late", signal], { stdio: "ignore" });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    expect(await new Promise<number | null>((resolve) => child.on("exit", resolve))).toBe(code);
    expect(stages()).toEqual([]);
  }, 30_000);
});
