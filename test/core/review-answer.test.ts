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
/** A path as a hook line holds it: a shell reads backslashes as escapes. */
const inHook = (...parts: string[]): string => path.join(...parts).replaceAll("\\", "/");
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
    expect(r.doc).toEqual({ state: "refused", refused: ["permissions"], reasons: [{ key: "permissions", reason: "not approved" }] });
    expect(homeBytes()).toEqual(before);
    expect(stages()).toEqual([]);
  });

  it("says why a no on an optional item refuses the suit", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x", "run.sh": "#!/bin/sh\n" });
    doc(`skills: [a]\nhooks:\n  - {event: stop, command: '${inHook(libraryDir(), "skills", "a", "run.sh")}'}\n`);
    recordRemoteOrigin("s", "github:x/y");
    const p = await plan();
    const hook = p.waiting.find((e) => e.type === "hook")!.key;
    expect(entryOf(p, "skills:a").optional).toBe(true);
    const before = homeBytes();
    const r = await answer(["skills:a"]);
    expect(r.code).toBe(5);
    expect(r.doc).toEqual({
      state: "refused",
      refused: [hook],
      reasons: [{ key: hook, reason: expect.stringContaining("is in skills:a, which the suit doesn't have") }],
    });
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

/*
 * An item approved earlier and then left out keeps its pin. When it can be
 * published again with the same bytes, it is listed again: the current lock
 * doesn't publish it.
 */
describe("suit review --plan lists what was approved, left out and comes back", { timeout: 30_000 }, () => {
  /** A remote suit whose server runs from its skill; the skill's change is refused, which drops the server too. */
  async function droppedServer(): Promise<void> {
    writeLibraryFile("skills", "a", { "SKILL.md": "first" });
    doc(`skills: [a]\nmcp:\n${server("one", `, env: {P: '${path.join(libraryDir(), "skills", "a", "SKILL.md")}'}`)}`);
    recordRemoteOrigin("s", "github:x/y");
    await answer();
    writeLibraryFile("skills", "a", { "SKILL.md": "second" });
    const r = await answer(["skills:a"]);
    expect(r.doc.inactive.map((i: { key: string }) => i.key).sort()).toEqual(["mcp:one", "skills:a"]);
    expect(entry()!.items["mcp:one"]).toMatchObject({ via: "prompt" });
  }

  it("a server dropped with a skill it runs from waits for an answer again", async () => {
    await droppedServer();
    const p = await plan();
    expect(p.waiting.map((e) => e.key).sort()).toEqual(["mcp:one", "skills:a"]);
    expect(entryOf(p, "mcp:one")).toMatchObject({ change: "new", leftOutBefore: true, optional: true });
    // Without its answer nothing is published.
    await refused({ fingerprint: p.fingerprint, answers: { "skills:a": true } }, "no answer for: mcp:one");
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", inactive: [], approved: expect.arrayContaining(["mcp:one", "skills:a"]) });
  });

  it("a no to it keeps it out and is remembered", async () => {
    await droppedServer();
    const r = await answer(["mcp:one"]);
    expect(r.doc.inactive).toEqual([{ key: "mcp:one", reason: "not approved" }]);
    expect(entry()!.items["mcp:one"]).toMatchObject({ via: "refused" });
  });

  it("an optional hook dropped with its skill is listed again when the skill is restored", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "first", "run.sh": "#!/bin/sh\n" });
    doc(`skills: [a]\nhooks:\n  - {event: stop, command: '${inHook(libraryDir(), "skills", "a", "run.sh")}', optional: true}\n`);
    recordRemoteOrigin("s", "github:x/y");
    await answer();
    const hook = Object.keys(entry()!.items).find((k) => k.startsWith("hook:"))!;
    writeLibraryFile("skills", "a", { "SKILL.md": "second" });
    const dropped = await answer(["skills:a"]);
    expect(dropped.doc.inactive.map((i: { key: string }) => i.key).sort()).toEqual([hook, "skills:a"]);
    writeLibraryFile("skills", "a", { "SKILL.md": "first" });
    const p = await plan();
    expect(entryOf(p, hook)).toMatchObject({ change: "new", leftOutBefore: true, optional: true });
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", inactive: [], approved: expect.arrayContaining([hook]) });
  });

  it("a server held for a literal secret is listed again once it is fixed", async () => {
    local(`mcp:\n${server("one")}`);
    await answer();
    doc(`mcp:\n${server("one", ", env: {API_TOKEN: canary123}")}`);
    const held = await answer((await plan()).waiting.map((e) => e.key));
    expect(held.doc.inactive).toEqual([{ key: "mcp:one", reason: expect.any(String) }]);
    doc(`mcp:\n${server("one")}`);
    const p = await plan();
    expect(entryOf(p, "mcp:one")).toMatchObject({ change: "new", leftOutBefore: true, optional: true });
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", inactive: [], approved: ["mcp:one"] });
  });

  it("a skill that left the library and came back waits for an answer", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    local(`skills: [a]\n`);
    await answer();
    fs.rmSync(path.join(libraryDir(), "skills", "a"), { recursive: true });
    await answer();
    expect(entry()!.inactive).toEqual([{ key: "skills:a", reason: "not in library" }]);
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    const p = await plan();
    expect(p.automatic).toEqual([]);
    expect(p.waiting).toEqual([expect.objectContaining({ key: "skills:a", change: "new", leftOutBefore: true, optional: true })]);
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", inactive: [] });
    expect((await plan()).automatic).toEqual([]);
  });

  it("the terminal review asks before it takes it back", async () => {
    await droppedServer();
    writeLibraryFile("skills", "a", { "SKILL.md": "first" });
    const r = await runCli(["review", "s"], { tty: true, answers: [true, true] });
    expect(r.code, r.stderr).toBe(0);
    expect(r.prompts).toHaveLength(2); // the skill and the server
    expect(entry()!.inactive).toEqual([]);
  });
});

/* The same items, on the paths with no list to tick: nothing returns unasked. */
describe("a left-out item does not return without a yes", { timeout: 60_000 }, () => {
  const inactive = (): string[] => entry()!.inactive.map((i) => i.key).sort();

  /** A server approved, held for a literal secret, then fixed: live again, still left out. */
  async function fixedServer(): Promise<void> {
    local(`mcp:\n${server("one")}`);
    await answer();
    doc(`mcp:\n${server("one", ", env: {API_TOKEN: canary123}")}`);
    await answer((await plan()).waiting.map((e) => e.key));
    doc(`mcp:\n${server("one")}`);
    expect(inactive()).toEqual(["mcp:one"]);
  }

  /** A skill approved, gone from the library, then back. */
  async function returnedSkill(record = local): Promise<void> {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    record(`skills: [a]\n`);
    await answer();
    fs.rmSync(path.join(libraryDir(), "skills", "a"), { recursive: true });
    await answer();
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    expect(inactive()).toEqual(["skills:a"]);
  }

  it.skipIf(process.platform === "win32")("suit run keeps a server out and says it waits, also when it publishes something else", async () => {
    withFakeClaudeOnPath();
    await fixedServer();
    writeLibraryFile("skills", "b", { "SKILL.md": "y" });
    doc(`skills: [b]\nmcp:\n${server("one")}`);
    const r = await runCli(["run", "s", "--no-input"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain("waiting for your approval");
    expect(inactive()).toEqual(["mcp:one"]);
  });

  it.skipIf(process.platform === "win32")("suit run keeps a skill out too", async () => {
    withFakeClaudeOnPath();
    await returnedSkill();
    writeLibraryFile("skills", "b", { "SKILL.md": "y" });
    doc(`skills: [a, b]\n`);
    const r = await runCli(["run", "s", "--no-input"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toContain("waiting for your approval");
    expect(inactive()).toEqual(["skills:a"]);
  });

  it("the terminal review shows it and asks; a no is remembered", async () => {
    await returnedSkill();
    const r = await runCli(["review", "s"], { tty: true, answers: [false] });
    expect(r.prompts).toHaveLength(1);
    expect(r.stdout + r.stderr).toContain("skills:a");
    expect(inactive()).toEqual(["skills:a"]);
    expect(entry()!.items["skills:a"]).toMatchObject({ via: "refused" });
  });

  it("a yes in the terminal puts it back", async () => {
    await fixedServer();
    const r = await runCli(["review", "s"], { tty: true, answers: [true] });
    expect(r.prompts).toHaveLength(1);
    expect(inactive()).toEqual([]);
  });

  it("--yes does not put back a skill of a remote suit", async () => {
    await returnedSkill((body) => (doc(body), recordRemoteOrigin("s", "github:x/y")));
    await runCli(["review", "s", "--yes"]);
    expect(inactive()).toEqual(["skills:a"]);
  });

  /** A local skill the owner answered no to. */
  async function refusedSkill(): Promise<void> {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    local(`skills: [a]\n`);
    await answer();
    fs.rmSync(path.join(libraryDir(), "skills", "a"), { recursive: true });
    await answer();
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    await answer(["skills:a"]);
    expect(entry()!.items["skills:a"]).toMatchObject({ via: "refused" });
  }

  it("a refused local skill is asked about again, never taken back on its own", async () => {
    await refusedSkill();
    await runCli(["review", "s"]);
    expect(inactive()).toEqual(["skills:a"]);
    const p = await plan();
    expect(p.automatic).toEqual([]);
    expect(entryOf(p, "skills:a")).toMatchObject({ refusedBefore: true });
    const r = await runCli(["review", "s"], { tty: true, answers: [false] });
    expect(r.prompts).toHaveLength(1);
    expect(inactive()).toEqual(["skills:a"]);
  });

  it.skipIf(process.platform === "win32").each([
    ["left out", returnedSkill],
    ["refused", refusedSkill],
  ])("a skill %s and then edited waits for a yes", async (_name, setUp) => {
    withFakeClaudeOnPath();
    await setUp();
    writeLibraryFile("skills", "a", { "SKILL.md": "edited" });
    const r = await runCli(["run", "s", "--no-input"]);
    expect(r.stderr).toContain("waiting for your approval");
    await runCli(["review", "s"]);
    expect(inactive()).toEqual(["skills:a"]);
    const asked = await runCli(["review", "s"], { tty: true, answers: [true] });
    expect(asked.prompts).toHaveLength(1);
    expect(inactive()).toEqual([]);
  });

  it("a rename does not forget a no", async () => {
    await refusedSkill();
    expect((await runCli(["rename", "s", "t"])).code).toBe(0);
    await runCli(["review", "t", "--yes"]);
    const read = readLockV2();
    const renamed = read.state === "ok" ? read.lock.suits.t : undefined;
    expect(renamed?.inactive.map((i) => i.key)).toEqual(["skills:a"]);
  });

  it("a skill left out before it was ever seen waits for a yes", async () => {
    local(`skills: [a]\n`);
    await answer();
    expect(inactive()).toEqual(["skills:a"]);
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    await runCli(["review", "s"]);
    expect(inactive()).toEqual(["skills:a"]);
    const asked = await runCli(["review", "s"], { tty: true, answers: [true] });
    expect(asked.prompts).toHaveLength(1);
    expect(inactive()).toEqual([]);
  });

  it("taking a refused skill out and putting it back does not forget the no", async () => {
    await refusedSkill();
    doc("");
    await runCli(["review", "s"]);
    doc(`skills: [a]\n`);
    await runCli(["review", "s"]);
    expect(inactive()).toEqual(["skills:a"]);
  });

  it.skipIf(process.platform === "win32")("suit run does not ask about a server whose skill was refused for good", async () => {
    withFakeClaudeOnPath();
    writeLibraryFile("skills", "a", { "SKILL.md": "first" });
    doc(`skills: [a]\nmcp:\n${server("one", `, env: {P: '${path.join(libraryDir(), "skills", "a", "SKILL.md")}'}`)}`);
    recordRemoteOrigin("s", "github:x/y");
    await answer();
    writeLibraryFile("skills", "a", { "SKILL.md": "second" });
    await answer(["skills:a"]);
    const r = await runCli(["run", "s"], { tty: true });
    expect(r.code, r.stderr).toBe(0);
    expect(r.prompts).toHaveLength(0);
    expect(r.stderr).not.toContain("waiting for your approval");
  });
});

describe("suit review --answer and env or header values", { timeout: 30_000 }, () => {
  const env = (v: string): string => `, env: {PLAIN: ${v}}`;

  /** A yes for everything waiting, `key` included, is taken, and the value isn't printed. */
  async function approves(key: string, value: string): Promise<void> {
    const p = await plan();
    expect(p.waiting.map((e) => e.key)).toContain(key);
    expect(entryOf(p, key).text).toContain(value);
    const r = await answer();
    expect(r.doc).toMatchObject({ state: "updated", inactive: [] });
    expect(r.doc.approved).toContain(key);
    expect(JSON.stringify(r.doc) + r.stderr).not.toContain(value);
    expect(entry()!.items[key]).toMatchObject({ via: "prompt", from: "app" });
  }

  it("takes a yes for a new and a changed env value", async () => {
    local(`mcp:\n${server("one", env("VALUEOLD1"))}`);
    await approves("mcp:one", "VALUEOLD1");
    doc(`mcp:\n${server("one", env("VALUENEW2"))}`);
    await approves("mcp:one", "VALUENEW2");
  });

  it("takes a yes for a new and a changed header value", async () => {
    const web = (v: string): string => `mcp:\n  web: {type: http, url: 'https://example.com/mcp', headers: {X-A: ${v}}}\n`;
    local(web("VALUEOLD1"));
    await approves("mcp:web", "VALUEOLD1");
    doc(web("VALUENEW2"));
    await approves("mcp:web", "VALUENEW2");
  });

  it("takes a yes for a new and a changed x-block value", async () => {
    const x = (v: string): string => `x-codex:\n  shell_environment_policy: {set: {K: ${v}}}\n`;
    local(x("VALUEOLD1"));
    await approves("x:codex", "VALUEOLD1");
    doc(x("VALUENEW2"));
    await approves("x:codex", "VALUENEW2");
  });

  it("changing only an env value changes the fingerprint", async () => {
    local(`mcp:\n${server("one", env("aaa"))}`);
    const first = await plan();
    doc(`mcp:\n${server("one", env("bbb"))}`);
    expect((await plan()).fingerprint).not.toBe(first.fingerprint);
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
    const value = inHook(libraryDir(), "skills", "a", SECRET);
    doc(`skills: [a]\nmcp:\n${server("one", `, env: {P: '${value}'}`)}`);
    recordRemoteOrigin("s", "github:x/y");
    expect((await runCli(["review", "s"], { tty: true, answers: [true, true] })).code).toBe(0);
    writeLibraryFile("skills", "a", { "SKILL.md": "second" });
    const r = await answer(["skills:a"]);
    expect(r.doc.inactive).toContainEqual({ key: "mcp:one", reason: expect.stringContaining("env P '<hidden>'") });
    silent(r);
  });

  it("or a part of one that a reason repeats unquoted", async () => {
    const value = path.join(libraryDir(), "skills", "SECRETSEG77", "data");
    local(`mcp:\n${server("one", `, env: {DIR: '${value}'}`)}${server("two")}`);
    const left = [{ key: "mcp:one", reason: "env DIR '<hidden>' is in <hidden>, which the suit doesn't have" }];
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
    expect(r.doc.reasons).toEqual([{ key: "permissions", reason: "not approved" }]);
    silent(r);
  });

  it("in the reason the answer is refused for", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x", [SECRET]: "#!/bin/sh\n" });
    const value = inHook(libraryDir(), "skills", "a", SECRET);
    doc(`skills: [a]\nmcp:\n${server("one", `, env: {P: '${value}'}`)}hooks:\n  - {event: stop, command: '${value}'}\n`);
    recordRemoteOrigin("s", "github:x/y");
    const r = await answer(["skills:a"]);
    expect(r.doc.state).toBe("refused");
    expect(r.doc.reasons).toHaveLength(1);
    silent(r);
  });

  it("in an error that quotes it", async () => {
    local(`mcp:\n${server("one", env)}`);
    const resolver: IntegrityResolver = {
      resolve: () => {
        throw new Error(`boom '${SECRET}'`);
      },
    };
    const restore = withStdin(Readable.from([Buffer.from(`{"fingerprint":"x","answers":{}}`)]));
    try {
      const r = await runCli(["review", "s", "--answer", "--json"], { resolver });
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: "boom '<hidden>'" });
      expect(r.stderr).not.toContain(SECRET);
    } finally {
      restore();
    }
  });
});
