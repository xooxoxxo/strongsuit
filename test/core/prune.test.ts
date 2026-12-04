import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DepRecord } from "../../src/core/deps/detect.js";
import { LockTimeoutError, withFileLock } from "../../src/core/fslock.js";
import { cacheDir, depsDir, libraryDir, lockFilePath, stagingDir, strongsuitCache, strongsuitHome } from "../../src/core/home.js";
import { commitSuitLock } from "../../src/core/lock.js";
import { pruneCache } from "../../src/core/prune.js";
import { setReadOnlyModes } from "../../src/core/publish.js";
import { outsideDir, useTempHome } from "./helpers.js";

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "prune-worker.ts");
const H = "a".repeat(64);
const NOW = new Date();
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

const key = (c: string): string => c.repeat(64);
const id = (c: string): string => c.repeat(32);

/** A read-only artifact entry `artifacts/<k>` (like compile's), plus its index line when `lastUsed` is given. */
function artifact(k: string, lastUsed?: string): string {
  const dir = path.join(cacheDir(), k);
  fs.mkdirSync(path.join(dir, "artifact"), { recursive: true });
  fs.writeFileSync(path.join(dir, "artifact", "settings.json"), "{}\n");
  fs.writeFileSync(path.join(dir, "result.json"), "{}");
  setReadOnlyModes(dir);
  if (lastUsed !== undefined) {
    const file = path.join(cacheDir(), "index.json");
    const index = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    index[k] = { digest: H, lastUsed };
    fs.writeFileSync(file, JSON.stringify(index));
  }
  return dir;
}

/** A read-only dependency copy `deps/<i>`. */
function depCopy(i: string): string {
  const dir = path.join(depsDir(), i);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "bin.js"), "// copy\n");
  setReadOnlyModes(dir);
  return dir;
}

function dep(i: string): DepRecord {
  return {
    key: `dep:mcp:m:npm:pkg@1.0.0:${i}`,
    owner: "mcp:m",
    kind: "npm",
    spec: "pkg@1.0.0",
    name: "pkg",
    version: "1.0.0",
    status: "pinned",
    artifact: { id: i, treeHash: H, entry: "bin.js" },
  };
}

function lockReferencing(...ids: string[]): void {
  commitSuitLock("s", null, { origin: { kind: "unknown" }, sourceManifestHash: H, items: {}, deps: ids.map(dep), inactive: [] });
}

/** A session record naming `artifactKey`, held by `pid`. */
function session(name: string, artifactKey: string, pid: number): void {
  const dir = path.join(strongsuitHome(), "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ artifactKey, pid }));
}

/** A pid that has exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid!;
}

/** A staging dir modified `ms` before now (real time: prune reads mtimes). */
function stagingAged(ms: number): void {
  const dir = path.join(stagingDir(), `stage-${ms}`);
  fs.mkdirSync(dir, { recursive: true });
  const t = new Date(Date.now() - ms);
  fs.utimesSync(dir, t, t);
}

const exists = (p: string): boolean => fs.existsSync(p);

describe("pruneCache (D7)", () => {
  useTempHome();

  it("prune keeps referenced copies, fresh artifacts and artifacts of live sessions", () => {
    const fresh = artifact(key("1"), ago(DAY));
    const old = artifact(key("2"), ago(30 * DAY));
    const live = artifact(key("3"), ago(30 * DAY));
    const deadSession = artifact(key("4"), ago(30 * DAY));
    const used = depCopy(id("a"));
    const unused = depCopy(id("b"));
    lockReferencing(id("a"));
    session("live", key("3"), process.pid);
    session("dead", key("4"), deadPid());

    const r = pruneCache({ now: NOW });
    expect(r.refused).toBeUndefined();
    expect(r.removed.sort()).toEqual([`artifacts/${key("2")}`, `artifacts/${key("4")}`, `deps/${id("b")}`].sort());
    expect(r.kept).toBe(3);
    expect(r.bytesFreed).toBeGreaterThan(0);
    expect([fresh, live, used].map(exists)).toEqual([true, true, true]);
    expect([old, deadSession, unused].map(exists)).toEqual([false, false, false]);
    // The index forgets what was removed.
    const index = JSON.parse(fs.readFileSync(path.join(cacheDir(), "index.json"), "utf8"));
    expect(Object.keys(index).sort()).toEqual([key("1"), key("3")]);
  });

  it("olderThanDays sets the age; an artifact without an index line goes by its mtime", () => {
    const k = artifact(key("1"), ago(3 * DAY));
    const noIndex = artifact(key("2"));
    expect(pruneCache({ now: NOW, olderThanDays: 7 }).removed).toEqual([]);
    expect(pruneCache({ now: new Date(Date.now() + 10 * DAY) }).removed.sort()).toEqual([`artifacts/${key("1")}`, `artifacts/${key("2")}`]);
    expect([k, noIndex].map(exists)).toEqual([false, false]);
  });

  it("prune refuses on an unreadable lock", () => {
    const a = artifact(key("1"), ago(30 * DAY));
    const d = depCopy(id("a"));
    fs.writeFileSync(lockFilePath(), "{");
    const r = pruneCache({ now: NOW });
    expect(r).toEqual({ removed: [], kept: 0, bytesFreed: 0, refused: "the lock is unreadable; nothing pruned" });
    expect([a, d].map(exists)).toEqual([true, true]);
    expect(fs.readFileSync(lockFilePath(), "utf8")).toBe("{");
  });

  it("two prunes at once don't both delete", () => {
    const a = artifact(key("1"), ago(30 * DAY));
    const d = depCopy(id("a"));
    fs.mkdirSync(strongsuitCache(), { recursive: true });
    // R12: withFileLock is synchronous, so the "other" prune holds prune.lock here.
    withFileLock(path.join(strongsuitCache(), "prune"), () => {
      expect(() => pruneCache({ now: NOW, timeoutMs: 100 })).toThrow(LockTimeoutError);
      expect([a, d].map(exists)).toEqual([true, true]);
    });
    const first = pruneCache({ now: NOW });
    const second = pruneCache({ now: NOW });
    expect(first.removed).toHaveLength(2);
    expect(second.removed).toEqual([]);
  });

  it("prune keeps a copy a running review just fetched", () => {
    const d = depCopy(id("a"));
    stagingAged(60 * 1000);
    expect(pruneCache({ now: NOW }).removed).toEqual([]);
    expect(exists(d)).toBe(true);

    fs.rmSync(stagingDir(), { recursive: true });
    stagingAged(2 * DAY);
    expect(pruneCache({ now: NOW }).removed).toEqual([`deps/${id("a")}`]);
    expect(exists(d)).toBe(false);
  });

  it("leftover .tmp-* and .bad-* dirs go once a day old; links and other names stay", () => {
    const made: string[] = [];
    for (const [dir, name, ageMs] of [
      [cacheDir(), ".tmp-Ab12cD", 2 * DAY],
      [cacheDir(), ".bad-0123abcd", 2 * DAY],
      [depsDir(), ".tmp-Zz9yy8", 2 * DAY],
      [cacheDir(), ".tmp-young1", 60 * 1000],
      [cacheDir(), ".bad-xyz", 2 * DAY],
      [cacheDir(), ".tmp-", 2 * DAY],
    ] as const) {
      const p = path.join(dir, name);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, "f"), "x");
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(p, t, t);
      made.push(p);
    }
    const out = outsideDir();
    if (process.platform !== "win32") fs.symlinkSync(out, path.join(cacheDir(), ".bad-0abc"));
    const dry = pruneCache({ now: NOW, dryRun: true });
    const expected = ["artifacts/.bad-0123abcd", "artifacts/.tmp-Ab12cD", "deps/.tmp-Zz9yy8"];
    expect(dry.removed.sort()).toEqual(expected);
    expect(made.every(exists)).toBe(true);
    const r = pruneCache({ now: NOW });
    expect(r.removed.sort()).toEqual(expected);
    expect(r.bytesFreed).toBeGreaterThan(0);
    expect(made.map(exists)).toEqual([false, false, false, true, true, true]);
    expect(exists(out)).toBe(true);
  });

  it("an entry whose last use is refreshed while prune waits on its lock is kept", async () => {
    const k = key("1");
    const dir = artifact(k, ago(30 * DAY));
    const entryLock = `${dir}.lock`;
    let child: ReturnType<typeof spawn> | undefined;
    let stdout = "";
    // Hold the entry's compile lock; refresh the index (as compile does) before releasing it.
    withFileLock(dir, () => {
      child = spawn(process.execPath, ["--import", "tsx", WORKER], { stdio: ["ignore", "pipe", "inherit"] });
      child.stdout!.on("data", (d: Buffer) => (stdout += d.toString()));
      const sleep = new Int32Array(new SharedArrayBuffer(4));
      // Wait until the child is blocked on the entry lock (it has the prune lock by then).
      const until = Date.now() + 15_000;
      while (!fs.existsSync(path.join(strongsuitCache(), "prune.lock")) && Date.now() < until) Atomics.wait(sleep, 0, 0, 25);
      Atomics.wait(sleep, 0, 0, 500);
      expect(fs.existsSync(entryLock)).toBe(true);
      const file = path.join(cacheDir(), "index.json");
      fs.writeFileSync(file, JSON.stringify({ [k]: { digest: H, lastUsed: new Date().toISOString() } }));
    });
    const code = await new Promise<number | null>((resolve) => child!.on("exit", resolve));
    expect(code).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.removed).toEqual([]);
    expect(exists(dir)).toBe(true);
  }, 30_000);

  it("prune --dry-run removes nothing", () => {
    const a = artifact(key("1"), ago(30 * DAY));
    const d = depCopy(id("a"));
    const r = pruneCache({ now: NOW, dryRun: true });
    expect(r.removed.sort()).toEqual([`artifacts/${key("1")}`, `deps/${id("a")}`]);
    expect(r.bytesFreed).toBeGreaterThan(0);
    expect([a, d].map(exists)).toEqual([true, true]);
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(cacheDir(), "index.json"), "utf8")))).toEqual([key("1")]);
  });

  it.skipIf(process.platform === "win32")("never follows a link out of the cache", () => {
    const out = outsideDir();
    fs.writeFileSync(path.join(out, "keep.txt"), "mine");
    fs.mkdirSync(cacheDir(), { recursive: true });
    fs.mkdirSync(depsDir(), { recursive: true });
    fs.symlinkSync(out, path.join(cacheDir(), key("5")));
    fs.symlinkSync(out, path.join(depsDir(), id("c")));
    const inner = artifact(key("6"), ago(30 * DAY));
    fs.chmodSync(inner, 0o755);
    fs.symlinkSync(out, path.join(inner, "escape"));
    fs.chmodSync(inner, 0o555);

    const r = pruneCache({ now: NOW });
    expect(r.removed).toEqual([`artifacts/${key("6")}`]);
    expect(fs.readFileSync(path.join(out, "keep.txt"), "utf8")).toBe("mine");
    expect(fs.statSync(out).mode & 0o200).toBe(0o200);
  });

  it.skipIf(process.platform === "win32")("refuses a cache dir that is a link out of the cache", () => {
    const out = outsideDir();
    fs.mkdirSync(path.join(out, key("7")), { recursive: true });
    fs.mkdirSync(strongsuitCache(), { recursive: true });
    fs.symlinkSync(out, cacheDir());
    expect(() => pruneCache({ now: NOW })).toThrow(/link/);
    expect(exists(path.join(out, key("7")))).toBe(true);
  });

  it("throws when the cache is inside the home's suits, library or snapshots", () => {
    for (const sub of ["suits", "library", "snapshots"]) {
      process.env.STRONGSUIT_CACHE = path.join(strongsuitHome(), sub, "c");
      expect(() => pruneCache({ now: NOW })).toThrow(/inside/);
    }
    process.env.STRONGSUIT_CACHE = libraryDir();
    expect(() => pruneCache({ now: NOW })).toThrow(/inside/);
  });
});
