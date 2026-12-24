/**
 * `suit review <suit> --answer`: an app sends the owner's yes/no answers and
 * the CLI does the review. It decides what may run on the owner's machine, so
 * nothing that wasn't listed, and nothing without an answer, is approved.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { setDefaultResolver, type IntegrityResolver } from "../../src/core/deps/resolve.js";
import { libraryDir, stagingDir, strongsuitHome } from "../../src/core/home.js";
import { readLockV2, recordLocalOrigin, recordRemoteOrigin, type SuitLock } from "../../src/core/lock.js";
import type { ReviewPlanJson } from "../../src/core/review/plan-json.js";
import { reviewSuit } from "../../src/core/review/review-suit.js";
import {
  fakeResolver,
  FIXTURE_SERVER_MJS,
  makeWritableRecursive,
  outsideDir,
  reviewedLocal,
  runCli,
  syntheticClaudeHome,
  useTempHome,
  withFakeClaudeOnPath,
  writeLibraryFile,
  writeSuit,
} from "./helpers.js";

useTempHome();

// The suite may itself run inside a suit session.
let session: string | undefined;
beforeEach(() => {
  session = process.env.STRONGSUIT_SESSION_ID;
  delete process.env.STRONGSUIT_SESSION_ID;
  syntheticClaudeHome({});
});
afterEach(() => {
  if (session === undefined) delete process.env.STRONGSUIT_SESSION_ID;
  else process.env.STRONGSUIT_SESSION_ID = session;
});

const server = (n: string, more = "", arg = n): string => `  ${n}: {command: '${FIXTURE_SERVER_MJS}', args: [${arg}]${more}}\n`;
const doc = (body: string, name = "s"): string => writeSuit(name, `version: 2\nname: ${name}\n${body}`);
function local(body: string): void {
  doc(body);
  recordLocalOrigin("s", "suit new");
}

function entry(): SuitLock | undefined {
  const read = readLockV2();
  return read.state === "ok" ? read.lock.suits.s : undefined;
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

async function plan(): Promise<ReviewPlanJson> {
  const r = await runCli(["review", "s", "--plan"]);
  expect(r.code, r.stdout + r.stderr).toBe(0);
  return JSON.parse(r.stdout) as ReviewPlanJson;
}
const entryOf = (p: ReviewPlanJson, key: string) => [...p.waiting, ...p.automatic].find((e) => e.key === key)!;

/** Replaces `process.stdin` for one call. */
function withStdin(stream: Readable): () => void {
  const real = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { value: stream, configurable: true });
  return () => Object.defineProperty(process, "stdin", real);
}

interface Result {
  code: number;
  doc: any;
  stderr: string;
  prompts: string[];
}

/** `--answer` with `input` on stdin (a string as written, else as JSON). */
async function send(input: unknown, argv: string[] = ["review", "s", "--answer", "--json"]): Promise<Result> {
  const text = typeof input === "string" ? input : JSON.stringify(input);
  const restore = withStdin(Readable.from([Buffer.from(text)]));
  try {
    const r = await runCli(argv, { tty: true });
    expect(r.stdout.trim().split("\n"), r.stdout + r.stderr).toHaveLength(1);
    return { code: r.code, doc: JSON.parse(r.stdout), stderr: r.stderr, prompts: r.prompts };
  } finally {
    restore();
  }
}

/** Plans, then answers each waiting key (`yes` unless named in `no`). */
async function answer(no: string[] = []): Promise<Result> {
  const p = await plan();
  return send({ fingerprint: p.fingerprint, answers: Object.fromEntries(p.waiting.map((e) => [e.key, !no.includes(e.key)])) });
}

/** A refused `--answer`: an error naming `text`, with the home untouched. */
async function refused(input: unknown, text: string, argv?: string[]): Promise<void> {
  const before = homeBytes();
  const r = await send(input, argv);
  expect(r.code).toBe(1);
  expect(r.doc).toEqual({ state: "error", message: expect.stringContaining(text) });
  expect(homeBytes()).toEqual(before);
  expect(stages()).toEqual([]);
}

describe("suit review --answer", { timeout: 30_000 }, () => {
  it("approves exactly what was answered yes", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    local(`skills: [a]\nmcp:\n${server("one")}${server("two")}`);
    const r = await answer(["mcp:two"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.prompts).toEqual([]);
    expect(r.doc).toEqual({
      state: "updated",
      revision: entry()!.revision,
      inactive: [{ key: "mcp:two", reason: "not approved" }],
      warnings: [],
      approved: ["mcp:one"],
    });
    const items = entry()!.items;
    expect(items["mcp:one"]).toMatchObject({ via: "prompt", from: "app" });
    expect(items["mcp:two"]).toMatchObject({ via: "refused", from: "app" });
    expect(items["skills:a"]).toMatchObject({ via: "local-origin" });
    expect(items["skills:a"]).not.toHaveProperty("from");
    expect(stages()).toEqual([]);
  });

  it("leaving out an optional server publishes without it", async () => {
    local(`mcp:\n${server("one")}`);
    const r = await answer(["mcp:one"]);
    expect(r.code).toBe(0);
    expect(r.doc).toMatchObject({ state: "updated", approved: [], inactive: [{ key: "mcp:one", reason: "not approved" }] });
    expect(entry()!.snapshot).toBeDefined();
  });

  it("an unchanged item refused before is asked again, and a yes undoes the no", async () => {
    local(`mcp:\n${server("one")}`);
    await answer(["mcp:one"]);
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", approved: ["mcp:one"], inactive: [] });
    const again = await send({ fingerprint: (await plan()).fingerprint, answers: {} });
    expect(again.doc).toMatchObject({ state: "current", approved: [] });
  });

  it("a no on permissions changes nothing", async () => {
    local(`permissions: {shell: allow}\nmcp:\n${server("one")}`);
    const before = homeBytes();
    const r = await answer(["permissions"]);
    expect(r.code).toBe(5);
    expect(r.doc).toEqual({ state: "refused", refused: ["permissions"] });
    expect(homeBytes()).toEqual(before);
    expect(stages()).toEqual([]);
  });

  it("a stale fingerprint changes nothing", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "first" });
    await reviewedLocal("s", `skills: [a]\n`, { a: "first" });
    const stale = async (change: () => unknown): Promise<void> => {
      doc(`skills: [a]\nmcp:\n${server("one")}`);
      const p = await plan();
      await change();
      const before = homeBytes();
      const r = await send({ fingerprint: p.fingerprint, answers: { "mcp:one": true } });
      expect(r.code).toBe(1);
      expect(r.doc).toEqual({ state: "changed", message: expect.any(String) });
      expect(homeBytes()).toEqual(before);
      expect(stages()).toEqual([]);
    };
    // A skill byte.
    await stale(() => writeLibraryFile("skills", "a", { "SKILL.md": "firsT" }));
    // A server argument.
    await stale(() => doc(`skills: [a]\nmcp:\n${server("one", "", "other")}`));
    // The lock revision: another review committed.
    await stale(async () => {
      writeLibraryFile("skills", "a", { "SKILL.md": "second" });
      const rev = entry()!.revision;
      await reviewSuit("s", { contentOnly: true, print: () => {} });
      expect(entry()!.revision).toBe(rev + 1);
    });
  });

  it("a commit that lost a race is changed, so the app plans again", async () => {
    await reviewedLocal("s", `mcp:\n${server("one")}`, {});
    doc(`mcp:\n${server("one")}${server("two")}`);
    const p = await plan();
    // Another review commits while this one is staging.
    const resolver: IntegrityResolver = {
      resolve: (deps, o) => {
        const file = path.join(strongsuitHome(), "suit.lock");
        const lock = JSON.parse(fs.readFileSync(file, "utf8"));
        lock.suits.s.revision += 1;
        fs.writeFileSync(file, JSON.stringify(lock));
        setDefaultResolver(fakeResolver);
        return fakeResolver.resolve(deps, o);
      },
    };
    const restore = withStdin(Readable.from([Buffer.from(JSON.stringify({ fingerprint: p.fingerprint, answers: { "mcp:two": true } }))]));
    try {
      const r = await runCli(["review", "s", "--answer", "--json"], { resolver });
      expect(r.code, r.stdout).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ state: "changed", message: expect.stringContaining("review again") });
    } finally {
      restore();
    }
    expect(entry()!.items).not.toHaveProperty("mcp:two");
  });

  it("a missing answer and an unknown key are refused", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    local(`skills: [a]\nmcp:\n${server("one")}${server("two")}`);
    const fingerprint = (await plan()).fingerprint;
    await refused({ fingerprint, answers: { "mcp:one": true } }, "mcp:two");
    await refused({ fingerprint, answers: { "mcp:one": true, "mcp:two": true, "mcp:three": true } }, "mcp:three");
    // An automatic item isn't waiting either.
    await refused({ fingerprint, answers: { "mcp:one": true, "mcp:two": true, "skills:a": false } }, "skills:a");
  });

  it("only a JSON boolean answers, in a document of the one shape", async () => {
    local(`mcp:\n${server("one")}`);
    const fingerprint = (await plan()).fingerprint;
    for (const value of ["true", "yes", 1, 0, null, {}, [true]]) {
      await refused({ fingerprint, answers: { "mcp:one": value } }, "mcp:one");
    }
    for (const input of [
      "",
      "not json",
      "[]",
      "null",
      { fingerprint },
      { answers: { "mcp:one": true } },
      { fingerprint: 1, answers: {} },
      { fingerprint, answers: [] },
      { fingerprint, answers: { "mcp:one": true }, yes: true },
    ]) {
      await refused(input, "answers");
    }
  });

  it("refuses more than 1 MiB on stdin while reading it", async () => {
    local(`mcp:\n${server("one")}`);
    let sent = 0;
    const endless = new Readable({
      read() {
        sent += 1;
        // Bounded here so a reader without a limit fails instead of hanging.
        this.push(sent > 64 ? null : Buffer.alloc(64 * 1024, 32));
      },
    });
    const restore = withStdin(endless);
    try {
      const r = await runCli(["review", "s", "--answer", "--json"]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: expect.stringContaining("1 MiB") });
    } finally {
      restore();
    }
    expect(sent).toBeLessThan(40);
    expect(stages()).toEqual([]);
  });

  it("refused inside a suit session", async () => {
    local(`mcp:\n${server("one")}`);
    const input = { fingerprint: (await plan()).fingerprint, answers: { "mcp:one": true } };
    const before = homeBytes();
    for (const id of ["abc", ""]) {
      process.env.STRONGSUIT_SESSION_ID = id;
      let read = false;
      const restore = withStdin(
        new Readable({
          read() {
            read = true;
            this.push(Buffer.from(JSON.stringify(input)));
            this.push(null);
          },
        }),
      );
      try {
        const r = await runCli(["review", "s", "--answer", "--json"]);
        expect(r.code).toBe(1);
        expect(JSON.parse(r.stdout)).toEqual({
          state: "error",
          message: "a session wearing a suit can't approve one; do it in the app or your own terminal",
        });
      } finally {
        restore();
      }
      expect(read).toBe(false);
      expect(homeBytes()).toEqual(before);
      expect(stages()).toEqual([]);
    }
  });

  it("refuses the flags that would approve or change what was listed", async () => {
    local(`mcp:\n${server("one")}`);
    const input = { fingerprint: (await plan()).fingerprint, answers: { "mcp:one": true } };
    for (const [argv, text] of [
      [["review", "s", "--answer"], "--json"],
      [["review", "s", "--answer", "--json", "--plan"], "--plan"],
      [["review", "s", "--answer", "--json", "--yes"], "--yes"],
      [["review", "s", "--answer", "--json", "--update"], "--update"],
      [["review", "s", "--answer", "--json", "--allow-young-deps"], "--allow-young-deps"],
      [["review", "--answer", "--json"], "name a suit"],
      [["review", "nosuch", "--answer", "--json"], "no suit 'nosuch'"],
    ] as const) {
      await refused(input, text, [...argv]);
    }
  });

  it("the core takes no yes, prompt or content-only review with an answer", async () => {
    local(`mcp:\n${server("one")}`);
    const a = { fingerprint: (await plan()).fingerprint, answers: { "mcp:one": false } };
    for (const extra of [{ yes: true }, { contentOnly: true }, { update: true }, { allowYoungDeps: true }]) {
      await expect(reviewSuit("s", { answer: a, print: () => {}, ...extra })).rejects.toThrow("answer");
    }
    expect(entry()!.snapshot).toBeUndefined();
    let asked = 0;
    const ask = async (): Promise<boolean> => {
      asked += 1;
      return true;
    };
    await reviewSuit("s", { answer: a, confirm: ask, confirmBatch: ask, interactive: true, print: () => {} });
    expect(asked).toBe(0);
    expect(entry()!.items["mcp:one"].via).toBe("refused");
  });

  it("answers a remote suit item by item", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    doc("skills: [a]\n");
    recordRemoteOrigin("s", "github:x/y");
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", approved: ["skills:a"] });
    expect(entry()!.items["skills:a"]).toMatchObject({ via: "prompt", from: "app" });
  });

  it("reads its answers from a real pipe", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    doc("skills: [a]\n");
    recordRemoteOrigin("s", "github:x/y");
    const input = JSON.stringify({ fingerprint: (await plan()).fingerprint, answers: { "skills:a": true } });
    const bin = fileURLToPath(new URL("../../src/bin.ts", import.meta.url));
    const child = spawn(process.execPath, ["--import", "tsx", bin, "review", "s", "--answer", "--json"], { stdio: ["pipe", "pipe", "pipe"] });
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    const exit = new Promise<number | null>((resolve) => child.on("exit", resolve));
    child.stdin.end(input);
    expect(await exit, stdout).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ state: "updated", approved: ["skills:a"] });
  }, 30_000);

  it.skipIf(process.platform === "win32")("suit run starts the suit after an answered review", async () => {
    const prev = process.cwd();
    process.chdir(outsideDir());
    onTestFinished(() => process.chdir(prev));
    const { markers } = withFakeClaudeOnPath();
    local(`mcp:\n${server("one")}`);
    expect((await answer()).code).toBe(0);
    const r = await runCli(["run", "s", "--no-input"]);
    expect(r.code, r.stderr).toBe(0);
    expect(fs.readFileSync(markers, "utf8")).toContain('"one"');
  }, 60_000);
});

/** `true` for `key` is refused and writes nothing; `false` is accepted. */
async function cantApprove(key: string): Promise<void> {
  const p = await plan();
  expect(entryOf(p, key)).toMatchObject({ hiddenValues: true });
  const answers = (yes: boolean) => Object.fromEntries(p.waiting.map((e) => [e.key, e.key === key ? yes : true]));
  const others = p.waiting.filter((e) => e.key !== key && e.hiddenValues === true);
  expect(others).toEqual([]);
  await refused(
    { fingerprint: p.fingerprint, answers: answers(true) },
    `${key}: it has env or header values the app can't show; review this suit with \`suit review s\` in your terminal`,
  );
  const r = await send({ fingerprint: p.fingerprint, answers: answers(false) });
  // A restriction answered no refuses the suit; an optional item is left out.
  expect(r.doc.state).toBe(entryOf(p, key).optional ? "updated" : "refused");
}

describe("suit review --answer and hidden values", { timeout: 30_000 }, () => {
  const env = (v: string): string => `, env: {PLAIN: ${v}}`;

  it("a new server with an env value can only be refused", async () => {
    local(`mcp:\n${server("one", env("secretive"))}`);
    await cantApprove("mcp:one");
  });

  it("a new remote server with a header value can only be refused", async () => {
    local("mcp:\n  web: {type: http, url: 'https://example.com/mcp', headers: {X-A: plain}}\n");
    await cantApprove("mcp:web");
  });

  it("a changed value, and an added name, can only be refused", async () => {
    await reviewedLocal("s", `mcp:\n${server("one", env("old"))}`, {});
    doc(`mcp:\n${server("one", env("new"))}`);
    await cantApprove("mcp:one");
    await reviewSuit("s", { interactive: true, confirmBatch: async () => true, print: () => {} });
    doc(`mcp:\n${server("one", ", env: {PLAIN: new, MORE: new}")}`);
    await cantApprove("mcp:one");
  });

  it("a value refused before can only be refused", async () => {
    local(`mcp:\n${server("one", env("v"))}`);
    expect((await runCli(["review", "s"], { tty: true, answers: [false] })).code).toBe(0);
    await cantApprove("mcp:one");
  });

  it("a masked value identical to the approved one can be approved", async () => {
    await reviewedLocal("s", `mcp:\n${server("one", env("same"))}`, {});
    doc(`mcp:\n${server("one", env("same"), "edited")}`);
    expect(entryOf(await plan(), "mcp:one")).not.toHaveProperty("hiddenValues");
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", approved: ["mcp:one"] });
  });

  it("an x-block env value can only be refused, and an identical one can be approved", async () => {
    const x = (v: string, model = "a"): string => `x-codex:\n  model_reasoning_effort: ${model}\n  shell_environment_policy: {set: {K: ${v}}}\n`;
    local(x("one"));
    await cantApprove("x:codex");
    await reviewSuit("s", { interactive: true, confirmBatch: async () => true, print: () => {} });
    doc(x("one", "b"));
    expect(entryOf(await plan(), "x:codex")).not.toHaveProperty("hiddenValues");
    expect((await answer()).doc).toMatchObject({ state: "updated", approved: ["x:codex"] });
    doc(x("two", "b"));
    await cantApprove("x:codex");
  });

  it("a native hook with an env value can only be refused, and an identical one can be approved", async () => {
    const x = (v: string, cmd = "true"): string =>
      `x-claude:\n  hooks:\n    Stop:\n      - {hooks: [{type: command, command: '${cmd}', env: {K: ${v}}}]}\n`;
    local(x("one"));
    const key = (await plan()).waiting[0].key;
    expect(key).toMatch(/^xhook:claude:/);
    await cantApprove(key);
    await reviewSuit("s", { interactive: true, confirmBatch: async () => true, print: () => {} });
    doc(x("one", "false"));
    expect(entryOf(await plan(), key)).not.toHaveProperty("hiddenValues");
    doc(x("two", "false"));
    await cantApprove(key);
  });

  it("removing a server with a value can be approved", async () => {
    await reviewedLocal("s", `permissions: {shell: deny}\nmcp:\n${server("one", env("v"))}`, {});
    doc("");
    const p = await plan();
    for (const e of [...p.waiting, ...p.automatic]) expect(e).not.toHaveProperty("hiddenValues");
    expect((await answer()).doc).toMatchObject({ state: "updated" });
  });

  it("changing only a masked env value changes the fingerprint", async () => {
    local(`mcp:\n${server("one", env("aaa"))}`);
    const first = await plan();
    doc(`mcp:\n${server("one", env("bbb"))}`);
    const second = await plan();
    expect(second.waiting.map((e) => e.text)).toEqual(first.waiting.map((e) => e.text));
    expect(second.fingerprint).not.toBe(first.fingerprint);
  });
});

describe("suit review --answer and __proto__ keys", { timeout: 30_000 }, () => {
  it("a __proto__ or constructor answer key is refused", async () => {
    local(`mcp:\n${server("one")}`);
    const fingerprint = (await plan()).fingerprint;
    for (const key of ["__proto__", "constructor"]) {
      await refused(`{"fingerprint":"${fingerprint}","answers":{"mcp:one":true,"${key}":true}}`, key);
    }
  });
});

describe("suit review --answer never prints an env or header value", { timeout: 30_000 }, () => {
  const SECRET = "VISIBLEVALUE123";
  const env = `, env: {PLAIN: ${SECRET}}`;
  /** A value the launch rules refuse, quoting it: a path inside the strongsuit home. */
  const inHome = (): string => `, env: {DIR: '${path.join(strongsuitHome(), SECRET)}'}`;
  const silent = (r: Result): void => {
    expect(JSON.stringify(r.doc)).not.toContain(SECRET);
    expect(r.stderr).not.toContain(SECRET);
  };

  it("of a server that is removed", async () => {
    await reviewedLocal("s", `mcp:\n${server("one", env)}`, {});
    doc("");
    const r = await answer();
    expect(r.doc.state).toBe("updated");
    silent(r);
  });

  it("of a server the stage holds inactive", async () => {
    local(`mcp:\n${server("one", inHome())}${server("two")}`);
    const r = await answer();
    expect(r.doc.inactive).toEqual([{ key: "mcp:one", reason: expect.stringContaining("env DIR '<hidden>'") }]);
    silent(r);
  });

  it("of a server dropped because a skill it needs was refused", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "first", [SECRET]: "x" });
    const value = path.join(libraryDir(), "skills", "a", SECRET);
    doc(`skills: [a]\nmcp:\n${server("one", `, env: {P: '${value}'}`)}`);
    recordRemoteOrigin("s", "github:x/y");
    expect((await runCli(["review", "s"], { tty: true, answers: [true, true] })).code).toBe(0);
    writeLibraryFile("skills", "a", { "SKILL.md": "second" });
    const r = await answer(["skills:a"]);
    expect(r.doc.inactive).toContainEqual({ key: "mcp:one", reason: expect.stringContaining("env P '<hidden>'") });
    silent(r);
  });

  it("or a part of one that a reason repeats unquoted, from --plan or --answer", async () => {
    const value = path.join(libraryDir(), "skills", "SECRETSEG77", "data");
    local(`mcp:\n${server("one", `, env: {DIR: '${value}'}`)}${server("two")}`);
    const left = [{ key: "mcp:one", reason: "env DIR '<hidden>' is in <hidden>, which the suit doesn't have" }];
    const planned = await runCli(["review", "s", "--plan"]);
    expect(JSON.parse(planned.stdout).leftOut).toEqual(left);
    expect(planned.stdout + planned.stderr).not.toContain("SECRETSEG77");
    const r = await answer();
    expect(r.doc.inactive).toEqual(left);
    expect(JSON.stringify(r.doc) + r.stderr).not.toContain("SECRETSEG77");
    // The terminal review shows it, as before.
    expect((await runCli(["review", "s"], { tty: true })).stdout).toContain("is in skills:SECRETSEG77, which");
  });

  it("of a suit edited while the answers are still coming in", async () => {
    local(`mcp:\n${server("one")}`);
    let edited = false;
    const late = new Readable({
      read() {
        if (!edited) doc(`mcp:\n${server("one", env)}`);
        edited = true;
        this.push(Buffer.from(`{"fingerprint":"x","answers":{}}`));
        this.push(null);
      },
    });
    const resolver: IntegrityResolver = {
      resolve: () => {
        throw new Error(`boom '${SECRET}'`);
      },
    };
    const restore = withStdin(late);
    try {
      const r = await runCli(["review", "s", "--answer", "--json"], { resolver });
      expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: "boom '<hidden>'" });
    } finally {
      restore();
    }
  });

  it("when the answer refuses the suit", async () => {
    await reviewedLocal("s", `mcp:\n${server("one", env)}`, {});
    doc(`permissions: {shell: allow}\nmcp:\n${server("two", inHome())}`);
    const r = await answer(["permissions"]);
    expect(r.doc.state).toBe("refused");
    silent(r);
  });

  it("in an error that quotes it, from --answer or --plan", async () => {
    local(`mcp:\n${server("one", env)}`);
    const resolver: IntegrityResolver = {
      resolve: () => {
        throw new Error(`boom '${SECRET}'`);
      },
    };
    const restore = withStdin(Readable.from([Buffer.from(`{"fingerprint":"x","answers":{}}`)]));
    try {
      for (const argv of [
        ["review", "s", "--answer", "--json"],
        ["review", "s", "--plan"],
      ]) {
        const r = await runCli(argv, { resolver });
        expect(r.code).toBe(1);
        expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: "boom '<hidden>'" });
        expect(r.stderr).not.toContain(SECRET);
      }
    } finally {
      restore();
    }
  });

  it("an approved value doesn't count when the previous snapshot is gone or tampered with", async () => {
    for (const harm of ["gone", "tampered"] as const) {
      const name = `s`;
      fs.rmSync(path.join(strongsuitHome(), "suit.lock"), { force: true });
      const { outcome } = await reviewedLocal(name, `mcp:\n${server("one", env, harm)}`, {});
      doc(`mcp:\n${server("one", env, "edited")}`);
      expect(entryOf(await plan(), "mcp:one")).not.toHaveProperty("hiddenValues");
      const dir = path.join(strongsuitHome(), "snapshots", outcome.snapshot.suit, outcome.snapshot.id);
      expect(fs.existsSync(dir), dir).toBe(true);
      makeWritableRecursive(dir);
      if (harm === "gone") fs.rmSync(dir, { recursive: true });
      else fs.writeFileSync(path.join(dir, "extra"), "x");
      expect(entryOf(await plan(), "mcp:one")).toMatchObject({ hiddenValues: true });
    }
  });
});
