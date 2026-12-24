/** `suit sessions [--suit <s>]`, and what `suit rename` does to session records. */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { processStart, recordSession, sessionById, sessionsDir, type SessionRecord } from "../../src/core/launch/sessions.js";
import { suitsDir } from "../../src/core/home.js";
import { outsideDir, runCli, useTempHome, writeSuit } from "../core/helpers.js";

useTempHome();

const kids: ChildProcess[] = [];
afterEach(() => {
  for (const k of kids.splice(0)) k.kill("SIGKILL");
});

/** A long-lived process whose program is named `name`; returns its pid. */
function sleeper(name = "sleep"): number {
  const bin = path.join(outsideDir(), name);
  fs.symlinkSync("/bin/sleep", bin);
  const child = spawn(bin, ["60"], { stdio: "ignore" });
  kids.push(child);
  return child.pid!;
}

const rec = (id: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  suit: "s",
  harness: "claude",
  cwd: "/w",
  launchedAt: "2026-12-01T00:00:00.000Z",
  artifactKey: "a".repeat(64),
  ...over,
});

type Row = { id: string; suits: string[]; harness: string; cwd: string; startedAt: string; running: boolean };
async function sessions(...args: string[]): Promise<Row[]> {
  const r = await runCli(["sessions", ...args, "--json"]);
  expect(r.code).toBe(0);
  expect(r.stdout.trim().split("\n")).toHaveLength(1);
  const doc = JSON.parse(r.stdout) as { state: string; sessions: Row[] };
  expect(doc.state).toBe("ok");
  return doc.sessions;
}

describe.skipIf(process.platform === "win32")("suit sessions", () => {
  it("a session worn as a+b lists both", async () => {
    recordSession(rec("one", { suit: "a+b" }));
    recordSession(rec("two", { suit: "c", harness: "codex", launchedAt: "2026-12-02T00:00:00.000Z" }));
    expect(await sessions()).toEqual([
      { id: "two", suits: ["c"], harness: "codex", cwd: "/w", startedAt: "2026-12-02T00:00:00.000Z", running: false },
      { id: "one", suits: ["a", "b"], harness: "claude", cwd: "/w", startedAt: "2026-12-01T00:00:00.000Z", running: false },
    ]);
    expect((await sessions("--suit", "b")).map((s) => s.id)).toEqual(["one"]);
    expect(await sessions("--suit", "nope")).toEqual([]);
  });

  it("a resumed session with an old launchedAt is running", async () => {
    const pid = sleeper();
    recordSession(rec("old", { launchedAt: "2020-01-01T00:00:00.000Z", pid, pidStartedAt: processStart(pid)! }));
    expect(sessionById("old")?.pidStartedAt).toBe(processStart(pid));
    expect((await sessions())[0]!.running).toBe(true);
  });

  it("a reused pid is not running", async () => {
    // The harness's name doesn't help once the record says when its process started.
    const pid = sleeper("claude");
    recordSession(rec("reused", { pid, pidStartedAt: "Mon Jan  1 00:00:00 2001" }));
    expect((await sessions())[0]!.running).toBe(false);
  });

  it("an older record without pidStartedAt still loads", async () => {
    recordSession(rec("named", { pid: sleeper("claude") }));
    recordSession(rec("other", { pid: sleeper(), launchedAt: "2026-11-01T00:00:00.000Z" }));
    expect((await sessions()).map((s) => [s.id, s.running])).toEqual([
      ["named", true],
      ["other", false],
    ]);
  });

  it("prints lines without --json", async () => {
    expect((await runCli(["sessions"])).stdout).toContain("no sessions");
    recordSession(rec("one", { suit: "a+b" }));
    expect((await runCli(["sessions"])).stdout).toContain("2026-12-01T00:00:00.000Z  one  a+b  claude  /w");
  });
});

describe("rename and sessions", () => {
  it("rename carries sessions along", async () => {
    writeSuit("a", "version: 2\nname: a\n");
    recordSession(rec("solo", { suit: "a" }));
    recordSession(rec("layered", { suit: "a+c", pid: 42, pidStartedAt: "x" }));
    recordSession(rec("second", { suit: "c+a" }));
    recordSession(rec("unrelated", { suit: "ab" }));
    // A field a newer suit wrote survives.
    const file = path.join(sessionsDir(), "solo.json");
    fs.writeFileSync(file, JSON.stringify({ ...rec("solo", { suit: "a" }), newer: 1 }));

    expect((await runCli(["rename", "a", "b", "--json"])).code).toBe(0);
    expect(["solo", "layered", "second", "unrelated"].map((id) => sessionById(id)?.suit)).toEqual(["b", "b+c", "c+b", "ab"]);
    expect(sessionById("layered")).toMatchObject({ pid: 42, pidStartedAt: "x" });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ newer: 1 });
    // Windows has no such file modes.
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("rename rolls back when a record can't be rewritten", async () => {
    writeSuit("a", "version: 2\nname: a\n");
    recordSession(rec("solo", { suit: "a" }));
    fs.chmodSync(sessionsDir(), 0o500);
    try {
      const r = await runCli(["rename", "a", "b", "--json"]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout).state).toBe("error");
    } finally {
      fs.chmodSync(sessionsDir(), 0o700);
    }
    expect(fs.existsSync(path.join(suitsDir(), "a", "suit.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(suitsDir(), "b"))).toBe(false);
    expect(sessionById("solo")?.suit).toBe("a");
  });
});
