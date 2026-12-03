import { fork, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { LockTimeoutError, releaseLock, withFileLock } from "../../src/core/fslock.js";
import { useTempHome } from "./helpers.js";

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "lock-worker.ts");

type Msg = string;

/** Forks the lock worker under tsx with an IPC channel. */
function startWorker(args: string[]): ChildProcess {
  return fork(WORKER, args, {
    execPath: process.execPath,
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
}

function exitCode(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    child.once("exit", (code) => resolve(code ?? -1));
  });
}

function nextMessage(child: ChildProcess, want: Msg): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMsg = (m: unknown) => {
      if (m === want) {
        child.off("message", onMsg);
        child.off("exit", onExit);
        resolve();
      }
    };
    const onExit = (code: number | null) => reject(new Error(`worker exited (${code}) before "${want}"`));
    child.on("message", onMsg);
    child.once("exit", onExit);
  });
}

/**
 * Worker A acquires the lock, sends "in" and waits (inside the lock) for the
 * go file. Worker B is started only after "in"; it sends "trying", then
 * acquires and appends "B". The parent releases A only after "trying".
 */
async function runPair(t: string): Promise<{ log: string; codes: number[] }> {
  const log = `${t}.log`;
  const go = `${t}.go`;
  fs.writeFileSync(log, "");
  const a = startWorker(["pair-a", t, log, go]);
  const aExit = exitCode(a);
  await nextMessage(a, "in");
  const b = startWorker(["pair-b", t, log]);
  const bExit = exitCode(b);
  await nextMessage(b, "trying");
  fs.writeFileSync(go, "");
  const codes = await Promise.all([aExit, bExit]);
  return { log: fs.readFileSync(log, "utf8"), codes };
}

/**
 * A lock file left by a dead pid; two workers, released together over IPC,
 * each do 50 read-increment-write cycles under the lock.
 */
async function runStaleContenders(t: string): Promise<{ counter: number; codes: number[] }> {
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
  fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: dead, nonce: "n", at: "" }));
  const counter = `${t}.counter`;
  fs.writeFileSync(counter, "0");
  const workers = [startWorker(["count", t, counter, "50"]), startWorker(["count", t, counter, "50"])];
  const exits = workers.map(exitCode);
  await Promise.all(workers.map((w) => nextMessage(w, "ready")));
  for (const w of workers) w.send("start");
  const codes = await Promise.all(exits);
  return { counter: Number(fs.readFileSync(counter, "utf8")), codes };
}

describe("withFileLock", () => {
  const home = useTempHome();
  let t = "";
  beforeEach(() => {
    t = path.join(home(), "target");
  });

  it("runs fn, then removes the lock", () => {
    expect(withFileLock(t, () => 42)).toBe(42);
    expect(fs.existsSync(`${t}.lock`)).toBe(false);
  });

  it("releases when fn throws", () => {
    expect(() =>
      withFileLock(t, () => {
        throw new Error("x");
      }),
    ).toThrow("x");
    expect(fs.existsSync(`${t}.lock`)).toBe(false);
  });

  it("times out on a real live holder (this process)", () => {
    fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: process.pid, nonce: "n", at: "" }));
    expect(() => withFileLock(t, () => 1, { timeoutMs: 100 })).toThrow(
      expect.objectContaining({ holderPid: process.pid }),
    );
    expect(() => withFileLock(t, () => 1, { timeoutMs: 50 })).toThrow(LockTimeoutError);
    // A lock we do not own is left in place.
    expect(JSON.parse(fs.readFileSync(`${t}.lock`, "utf8")).nonce).toBe("n");
  });

  it("steals from a real dead pid", () => {
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid!; // exited child
    fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: dead, nonce: "n", at: "" }));
    expect(withFileLock(t, () => "ok")).toBe("ok");
    expect(fs.existsSync(`${t}.lock`)).toBe(false);
    expect(fs.readdirSync(home())).toEqual([]);
  });

  it("uses the isAlive option to judge the holder", () => {
    fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: process.pid, nonce: "n", at: "" }));
    expect(withFileLock(t, () => "ok", { isAlive: () => false })).toBe("ok");
    expect(fs.readdirSync(home())).toEqual([]);
  });

  it("treats an unreadable lock as stale only after 200 ms", () => {
    fs.writeFileSync(`${t}.lock`, "not json");
    expect(() => withFileLock(t, () => 1, { timeoutMs: 100 })).toThrow(
      expect.objectContaining({ holderPid: null }),
    );
    const start = Date.now();
    expect(withFileLock(t, () => "ok", { timeoutMs: 2000 })).toBe("ok");
    expect(Date.now() - start).toBeGreaterThanOrEqual(190);
    expect(fs.readdirSync(home())).toEqual([]);
  });

  it("holds the lock file with our pid while fn runs", () => {
    const seen = withFileLock(t, () => JSON.parse(fs.readFileSync(`${t}.lock`, "utf8")));
    expect(seen.pid).toBe(process.pid);
    expect(typeof seen.nonce).toBe("string");
    expect(typeof seen.at).toBe("string");
  });

  it("does not remove a lock that another owner put in place during fn", () => {
    withFileLock(t, () => {
      fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: process.pid, nonce: "other", at: "" }));
    });
    expect(JSON.parse(fs.readFileSync(`${t}.lock`, "utf8")).nonce).toBe("other");
  });

  it("release clears our lock even while a contender has it parked", () => {
    const lock = `${t}.lock`;
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
    fs.writeFileSync(lock, JSON.stringify({ pid: dead, nonce: "D", at: "" }));
    let calls = 0;
    // Y (this call) judges D dead; meanwhile X recovers and acquires, so Y's
    // rename moves X's live lock aside. X releases inside Y's window.
    const isAlive = (pid: number): boolean => {
      calls++;
      if (calls === 1) {
        expect(pid).toBe(dead);
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: "X", at: "" }));
        return false;
      }
      if (calls === 2) {
        expect(fs.existsSync(lock)).toBe(false); // Y has parked X's lock
        releaseLock(lock, "X");
        return true;
      }
      return true;
    };
    expect(withFileLock(t, () => "ok", { isAlive, timeoutMs: 500 })).toBe("ok");
    expect(calls).toBeGreaterThanOrEqual(2);
    const left = fs
      .readdirSync(home())
      .filter((f) => f.startsWith("target.lock"))
      .map((f) => fs.readFileSync(path.join(home(), f), "utf8"));
    expect(left.filter((body) => body.includes('"X"'))).toEqual([]);
    expect(left).toEqual([]);
  });

  it("a parked lock that its owner clears while we restore it is not an error", () => {
    const lock = `${t}.lock`;
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid!;
    fs.writeFileSync(lock, JSON.stringify({ pid: dead, nonce: "D", at: "" }));
    let calls = 0;
    // Call 1: D is dead, X takes the lock. Call 2: Y's re-read after the
    // rename sees X alive and parks it. Call 3 (inside Y's restore, before the
    // link back): X releases, which removes the parked copy.
    const isAlive = (pid: number): boolean => {
      calls++;
      if (calls === 1) {
        expect(pid).toBe(dead);
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: "X", at: "" }));
        return false;
      }
      if (calls === 3) releaseLock(lock, "X");
      return true;
    };
    expect(withFileLock(t, () => "ok", { isAlive, timeoutMs: 500 })).toBe("ok");
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(fs.readdirSync(home()).filter((f) => f.startsWith("target.lock"))).toEqual([]);
  });

  it("a holder keeps exclusion while a second process waits (IPC ordering)", async () => {
    expect(await runPair(t)).toEqual({ log: "AB", codes: [0, 0] });
  }, 20_000);

  it("two contenders recovering one stale lock: exactly one enters at a time", async () => {
    expect(await runStaleContenders(t)).toEqual({ counter: 100, codes: [0, 0] });
    expect(fs.existsSync(`${t}.lock`)).toBe(false);
  }, 30_000);
});
