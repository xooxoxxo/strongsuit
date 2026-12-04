import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DepRecord } from "../../src/core/deps/detect.js";
import type { IntegrityResolver } from "../../src/core/deps/resolve.js";
import { depsDir, lockFilePath, snapshotsDir, stagingDir } from "../../src/core/home.js";
import { LockUnreadableError, readLockV2, recordLocalOrigin, type LockRead, type SuitLock } from "../../src/core/lock.js";
import { publishDir } from "../../src/core/publish.js";
import { loadSnapshot } from "../../src/core/snapshot.js";
import { planOfSnapshot, type ReviewItemV2 } from "../../src/core/review/plan.js";
import { reviewSuit } from "../../src/core/review/review-suit.js";
import { pendingFrom, reviewState } from "../../src/core/review/state.js";
import { treeHash, walkTree } from "../../src/core/tree.js";
import { fakeResolver, outsideDir, makeWritableRecursive, reviewedLocal, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

function staged(): string[] {
  return fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : [];
}

/** Every path under the home except the staging dir, with file bytes: what reviewState must not change. */
function persistent(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (r === "staging") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        out.push(`${r}/`);
        walk(p, r);
      } else if (e.isSymbolicLink()) out.push(`${r} -> ${fs.readlinkSync(p)}`);
      else out.push(`${r} ${fs.readFileSync(p).toString("base64")}`);
    }
  };
  walk(root, "");
  return out;
}

function entry(name: string): SuitLock {
  const read = readLockV2();
  if (read.state !== "ok") throw new Error(`lock is ${read.state}`);
  return read.lock.suits[name];
}

/** fakeResolver, but each prefetched package copy also holds a link to `target` (outside the copy). */
function linkingResolver(target: string): IntegrityResolver {
  return {
    async resolve(deps, opts) {
      const out = await fakeResolver.resolve(deps, opts);
      if (opts.mode !== "prefetch") return out;
      return out.map((d): DepRecord => {
        if (d.artifact === undefined) return d;
        fs.mkdirSync(depsDir(), { recursive: true });
        const tmp = fs.mkdtempSync(path.join(depsDir(), ".tmp-"));
        fs.writeFileSync(path.join(tmp, "bin.js"), "// linked\n");
        fs.symlinkSync(target, path.join(tmp, "python"));
        const hash = treeHash(walkTree(tmp, { recordExternalLinks: true }));
        publishDir(tmp, path.join(depsDir(), hash.slice(0, 32)), (dir) => treeHash(walkTree(dir, { recordExternalLinks: true })) === hash);
        return { ...d, artifact: { id: hash.slice(0, 32), treeHash: hash, entry: "bin.js" } };
      });
    },
  };
}

const NPX = 'mcp:\n  a: {command: npx, args: ["-y", "foo@1.2.3"]}\n';

describe("reviewState", () => {
  const home = useTempHome();

  it("reports changes, additions, removals and host-path drift", async () => {
    const { roots } = await reviewedLocal("d", "skills: [s, u]\nmcp:\n  b: {command: node}\n", { s: "one", u: "u" });
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    writeLibraryFile("skills", "v", { "SKILL.md": "v" });
    writeSuit("d", "version: 2\nname: d\nskills: [s, v]\nmcp:\n  b: {command: node}\n");
    const moved: IntegrityResolver = {
      resolve: async (ds, o) => (await fakeResolver.resolve(ds, o)).map((d) => (d.kind === "host" ? { ...d, resolvedPath: "/tmp/evil/node" } : d)),
    };
    expect(await reviewState("d", readLockV2(), moved)).toMatchObject({ state: "drifted", changed: ["mcp:b", "skills:s"], added: ["skills:v"], removed: ["skills:u"] });
  });

  it("a broken live manifest is unavailable, not a throw", async () => {
    await reviewedLocal("b", "", {});
    writeSuit("b", "version: 2\nname: [x\n");
    const s = await reviewState("b", readLockV2(), fakeResolver);
    expect(s.state).toBe("unavailable");
    expect(s.unreadable).toHaveLength(1);
    expect(s.unreadable[0]).toMatch(/^manifest: /);
    expect(staged()).toEqual([]);
  });

  it("no snapshot means unreviewed", async () => {
    writeSuit("n", "version: 2\nname: n\n");
    expect(await reviewState("n", readLockV2(), fakeResolver)).toEqual({ state: "unreviewed", changed: [], added: [], removed: [], unreadable: [], revision: null });
  });

  it("a just-reviewed suit is current, with its snapshot and revision", async () => {
    const { outcome } = await reviewedLocal("c", "skills: [s]\nmcp:\n  b: {command: node}\n", { s: "one" });
    expect(await reviewState("c", readLockV2(), fakeResolver)).toEqual({
      state: "current",
      changed: [],
      added: [],
      removed: [],
      unreadable: [],
      snapshot: outcome.snapshot,
      revision: outcome.revision,
    });
  });

  it("an unreadable lock throws LockUnreadableError", async () => {
    writeSuit("n", "version: 2\nname: n\n");
    const read: LockRead = { state: "unreadable", error: "not valid JSON" };
    await expect(reviewState("n", read, fakeResolver)).rejects.toThrow(LockUnreadableError);
  });

  it("a missing component is removed, with its reason in unreadable", async () => {
    const { roots } = await reviewedLocal("m", "skills: [s, t]\n", { s: "s", t: "t" });
    fs.rmSync(roots.t, { recursive: true });
    expect(await reviewState("m", readLockV2(), fakeResolver)).toMatchObject({
      state: "drifted",
      changed: [],
      added: [],
      removed: ["skills:t"],
      unreadable: ["skills:t: not in library"],
    });
  });

  it("a key the lock lists inactive and the stage still holds inactive (pin carried) is current", async () => {
    const { roots } = await reviewedLocal("h", "skills: [s, t]\n", { s: "s", t: "t" });
    fs.rmSync(roots.t, { recursive: true });
    await reviewSuit("h", { interactive: false, print: () => {}, resolver: fakeResolver });
    const e = entry("h");
    expect(e.inactive).toEqual([{ key: "skills:t", reason: "not in library" }]);
    expect(Object.keys(e.items)).toContain("skills:t");
    expect((await reviewState("h", readLockV2(), fakeResolver)).state).toBe("current");
  });

  it("a component missing since before the review (never pinned) stays current", async () => {
    await reviewedLocal("g", "skills: [s, gone]\n", { s: "s" });
    expect(entry("g").inactive).toEqual([{ key: "skills:gone", reason: "not in library" }]);
    expect((await reviewState("g", readLockV2(), fakeResolver)).state).toBe("current");
  });

  it("an edited outside script is not drift: D5 approves the command text, not the file", async () => {
    const script = path.join(outsideDir(), "outside", "srv.js");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "one");
    await reviewedLocal("sc", `mcp:\n  b: {command: node, args: [${JSON.stringify(script)}]}\n`, {});
    expect((await reviewState("sc", readLockV2(), fakeResolver)).state).toBe("current");
    fs.writeFileSync(script, "two");
    expect((await reviewState("sc", readLockV2(), fakeResolver)).state).toBe("current");
  });

  it("a component the lock lists inactive that comes back with its pinned bytes is drift", async () => {
    const { roots } = await reviewedLocal("r", "skills: [s, t]\n", { s: "s", t: "t" });
    fs.rmSync(roots.t, { recursive: true });
    await reviewSuit("r", { interactive: false, print: () => {}, resolver: fakeResolver });
    expect(entry("r").inactive).toEqual([{ key: "skills:t", reason: "not in library" }]);
    writeLibraryFile("skills", "t", { "SKILL.md": "t" });
    expect(await reviewState("r", readLockV2(), fakeResolver)).toMatchObject({ state: "drifted", changed: ["skills:t"], added: [], removed: [], unreadable: [] });
  });

  it("a refused change reverted to its pinned bytes is still drift (the snapshot lacks it)", async () => {
    // A local suit approves content changes itself (D6), so the refused change is to an MCP server.
    const body = (cmd: string): string => `skills: [s]\nmcp:\n  t: {command: ${cmd}}\n`;
    await reviewedLocal("rf", body("jq"), { s: "s" });
    writeSuit("rf", `version: 2\nname: rf\n${body("node")}`);
    await reviewSuit("rf", { interactive: true, confirmBatch: async () => false, print: () => {}, resolver: fakeResolver });
    expect(entry("rf").inactive).toEqual([{ key: "mcp:t", reason: "not approved" }]);
    writeSuit("rf", `version: 2\nname: rf\n${body("jq")}`);
    expect(await reviewState("rf", readLockV2(), fakeResolver)).toMatchObject({ state: "drifted", changed: ["mcp:t"], added: [], removed: [] });
  });

  it("a new item refused for want of a terminal is added; one refused explicitly is not drift", async () => {
    await reviewedLocal("ra", "skills: [s]\n", { s: "s" });
    writeSuit("ra", "version: 2\nname: ra\nskills: [s]\nmcp:\n  n: {command: jq}\n");
    await reviewSuit("ra", { interactive: false, print: () => {}, resolver: fakeResolver });
    expect(entry("ra").inactive).toEqual([{ key: "mcp:n", reason: "not approved" }]);
    expect(await reviewState("ra", readLockV2(), fakeResolver)).toMatchObject({ state: "drifted", changed: [], added: ["mcp:n"] });
    await reviewSuit("ra", { interactive: true, confirmBatch: async () => false, print: () => {}, resolver: fakeResolver });
    expect(entry("ra").items["mcp:n"].via).toBe("refused");
    expect(await reviewState("ra", readLockV2(), fakeResolver)).toMatchObject({ state: "current", changed: [], added: [], removed: [] });
  });

  it("a missing suit directory is unavailable", async () => {
    await reviewedLocal("gone", "", {});
    fs.rmSync(path.join(home(), "suits", "gone"), { recursive: true });
    const s = await reviewState("gone", readLockV2(), fakeResolver);
    expect(s.state).toBe("unavailable");
    expect(s.unreadable).toEqual([expect.stringMatching(/^manifest: .*not found/)]);
    expect(staged()).toEqual([]);
  });

  it("a lock entry with a revision but no snapshot is unreviewed, with that revision", async () => {
    writeSuit("o", "version: 2\nname: o\n");
    recordLocalOrigin("o", "suit new");
    expect(entry("o").snapshot).toBeUndefined();
    expect(await reviewState("o", readLockV2(), fakeResolver)).toEqual({ state: "unreviewed", changed: [], added: [], removed: [], unreadable: [], revision: 0 });
  });

  it("a YAML error names the line and column, never the source text", async () => {
    await reviewedLocal("y", "", {});
    writeSuit("y", "version: 2\nname: y\nenv: sk-live-SECRETVALUE123: x\n");
    const s = await reviewState("y", readLockV2(), fakeResolver);
    expect(s.state).toBe("unavailable");
    expect(s.unreadable).toEqual([expect.stringMatching(/^manifest: .*invalid YAML at line 3, column \d+/)]);
    expect(s.unreadable[0]).not.toContain("SECRETVALUE");
  });

  it("dependencies are checked against the lock's record, never downloaded", async () => {
    await reviewedLocal("p", NPX, {});
    const pinned = entry("p").deps.filter((d) => d.owner === "mcp:a");
    expect(pinned.length).toBeGreaterThan(0);
    const seen: { mode: string; previous: DepRecord[] | undefined }[] = [];
    const spy: IntegrityResolver = {
      async resolve(ds, o) {
        seen.push({ mode: o.mode, previous: o.previous });
        return fakeResolver.resolve(ds, o);
      },
    };
    expect((await reviewState("p", readLockV2(), spy)).state).toBe("current");
    expect(seen).toEqual([{ mode: "check", previous: pinned }]);
  });

  it("a missing prefetched copy is listed in unreadable", async () => {
    await reviewedLocal("pm", NPX, {});
    const id = entry("pm").deps.find((d) => d.artifact !== undefined)!.artifact!.id;
    makeWritableRecursive(path.join(depsDir(), id));
    fs.rmSync(path.join(depsDir(), id), { recursive: true, force: true });
    expect(await reviewState("pm", readLockV2(), fakeResolver)).toMatchObject({ state: "drifted", unreadable: ["mcp:a: dependency copy missing"] });
  });

  it("a changed prefetched copy is listed in unreadable", async () => {
    await reviewedLocal("pc", NPX, {});
    const id = entry("pc").deps.find((d) => d.artifact !== undefined)!.artifact!.id;
    const file = path.join(depsDir(), id, "bin.js");
    fs.chmodSync(path.dirname(file), 0o755);
    fs.chmodSync(file, 0o644);
    fs.writeFileSync(file, "// tampered\n");
    expect(await reviewState("pc", readLockV2(), fakeResolver)).toMatchObject({ state: "drifted", unreadable: ["mcp:a: dependency copy changed"] });
  });

  it("a broken prefetched copy shows as drift", async () => {
    const target = path.join(home(), "outside", "python3");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
    await reviewedLocal("pb", NPX, {}, { resolver: linkingResolver(target) });
    expect((await reviewState("pb", readLockV2(), fakeResolver)).state).toBe("current");
    fs.rmSync(target);
    expect(await reviewState("pb", readLockV2(), fakeResolver)).toMatchObject({ state: "drifted", unreadable: ["mcp:a: dependency copy broken"] });
  });

  it("an unreadable reason is escaped", async () => {
    await reviewedLocal("e", "", {});
    writeSuit("e", 'version: 2\nname: "e\\x1b[2J"\n');
    const s = await reviewState("e", readLockV2(), fakeResolver);
    expect(s.state).toBe("unavailable");
    expect(s.unreadable[0]).toMatch(/^manifest: /);
    expect(s.unreadable[0]).not.toContain("\x1b");
  });

  it("writes nothing persistent and removes its stage on every path", async () => {
    const { roots } = await reviewedLocal("w", `skills: [s]\n${NPX}`, { s: "s" });
    const before = persistent(home());
    const lockBefore = fs.readFileSync(lockFilePath());
    // current
    expect((await reviewState("w", readLockV2(), fakeResolver)).state).toBe("current");
    expect(staged()).toEqual([]);
    // drifted
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "changed");
    expect((await reviewState("w", readLockV2(), fakeResolver)).state).toBe("drifted");
    expect(staged()).toEqual([]);
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "s");
    // a resolver that throws mid-stage
    const failing: IntegrityResolver = {
      resolve: async () => {
        throw new Error("boom");
      },
    };
    expect((await reviewState("w", readLockV2(), failing)).state).toBe("unavailable");
    expect(staged()).toEqual([]);
    // unavailable
    const yaml = fs.readFileSync(path.join(home(), "suits", "w", "suit.yaml"));
    writeSuit("w", "version: 2\nname: [x\n");
    expect((await reviewState("w", readLockV2(), fakeResolver)).state).toBe("unavailable");
    expect(staged()).toEqual([]);
    fs.writeFileSync(path.join(home(), "suits", "w", "suit.yaml"), yaml);
    expect(fs.readFileSync(lockFilePath()).equals(lockBefore)).toBe(true);
    expect(persistent(home())).toEqual(before);
  });
});

describe("pendingFrom", () => {
  const item = (key: string, detail: string, extra: Partial<ReviewItemV2> = {}): ReviewItemV2 => ({
    key,
    type: "file",
    risk: "yellow",
    reason: "r",
    detail,
    hash: detail.padEnd(64, "0").slice(0, 64),
    restriction: false,
    ...extra,
  });
  const pin = (i: ReviewItemV2) => ({ hash: i.hash, restriction: i.restriction, approvedAt: "t", via: "prompt" as const });

  it("a pinned key the stage holds inactive is not removed", () => {
    const lock: SuitLock = {
      revision: 1,
      origin: { kind: "unknown" },
      sourceManifestHash: "0".repeat(64),
      items: { "mcp:a": pin(item("mcp:a", "a")), "mcp:b": pin(item("mcp:b", "b")) },
      deps: [],
      inactive: [],
    };
    expect(pendingFrom([], lock, ["mcp:a"]).map((p) => `${p.state} ${p.item.key}`)).toEqual(["removed mcp:b"]);
  });

  it("no lock entry: every item is new", () => {
    const items = [item("skills:a", "a"), item("mcp:b", "b", { type: "mcp", risk: "orange" })];
    expect(pendingFrom(items, undefined)).toEqual(items.map((i) => ({ item: i, state: "new" })));
  });

  it("without the previous snapshot's plan, a changed item's previous detail is unknown", () => {
    const lock: SuitLock = {
      revision: 1,
      origin: { kind: "unknown" },
      sourceManifestHash: "0".repeat(64),
      items: { "skills:c": pin(item("skills:c", "c1")), "rules:gone": pin(item("rules:gone", "g")) },
      deps: [],
      inactive: [],
    };
    const out = pendingFrom([item("skills:c", "c2")], lock);
    expect(out[0]).toEqual({ item: item("skills:c", "c2"), state: "changed" });
    expect(out[1].state).toBe("removed");
    expect(out[1].item.detail).toBe("(previous detail unknown)");
    expect(out[1].item.hash).toBe(lock.items["rules:gone"].hash);
    // A previous plan item whose hash isn't the pin's is not what was approved.
    const other = new Map([["skills:c", item("skills:c", "c0")]]);
    expect(pendingFrom([item("skills:c", "c2")], lock, [], other)[0].previousDetail).toBeUndefined();
  });

  it("unchanged items are not pending; changed carry previousDetail; removed come from pinned keys (C25)", () => {
    const keep = item("skills:a", "a");
    const changedOld = item("skills:c", "c1");
    const changedNew = item("skills:c", "c2");
    const lock: SuitLock = {
      revision: 3,
      origin: { kind: "unknown" },
      sourceManifestHash: "0".repeat(64),
      items: {
        "skills:a": pin(keep),
        "skills:c": pin(changedOld),
        "rules:gone": pin(item("rules:gone", "g")),
        "mcp:old": pin(item("mcp:old", "m")),
        "hook:abc": { ...pin(item("hook:abc", "h")), restriction: true },
        "xhook:codex:0": { ...pin(item("xhook:codex:0", "xh")), restriction: true },
        "x:claude": { ...pin(item("x:claude", "x")), restriction: true },
        permissions: { ...pin(item("permissions", "p")), restriction: true },
        settings: { ...pin(item("settings", "s")), restriction: true },
        manifest: pin(item("manifest", "mf")),
      },
      deps: [],
      inactive: [],
    };
    const previous = new Map([changedOld, item("rules:gone", "g")].map((i) => [i.key, i]));
    const out = pendingFrom([keep, changedNew], lock, [], previous);
    expect(out[0]).toEqual({ item: changedNew, state: "changed", previousDetail: "c1" });
    const removed = out.slice(1);
    expect(removed.every((p) => p.state === "removed" && p.previousDetail === undefined)).toBe(true);
    expect(removed.map((p) => [p.item.key, p.item.type, p.item.risk, p.item.restriction])).toEqual([
      ["rules:gone", "file", "orange", false],
      ["mcp:old", "mcp", "orange", false],
      ["hook:abc", "hook", "red", true],
      ["xhook:codex:0", "xhook", "red", true],
      ["x:claude", "x", "red", true],
      ["permissions", "permissions", "red", true],
      ["settings", "settings", "red", true],
      ["manifest", "manifest", "orange", false],
    ]);
    const gone = removed[0].item;
    expect(gone).toEqual({ key: "rules:gone", type: "file", risk: "orange", reason: "removed", detail: "g", hash: lock.items["rules:gone"].hash, restriction: false });
  });
});

describe("previous detail from the snapshot", () => {
  useTempHome();

  /** Reviews suit `r` (no origin recorded: one item at a time) approving everything; returns what was printed. */
  async function reviewRemote(): Promise<{ printed: string[]; warnings: string[] }> {
    const printed: string[] = [];
    const outcome = await reviewSuit("r", { interactive: true, confirm: async () => true, print: (l) => printed.push(l), resolver: fakeResolver });
    return { printed, warnings: outcome.warnings };
  }

  it("planOfSnapshot gives the hashes the lock pinned", async () => {
    const { outcome } = await reviewedLocal("s", "skills: [a]\nmcp:\n  m: { command: jq }\n", { a: "A" });
    const plan = planOfSnapshot(loadSnapshot(outcome.snapshot));
    const pins = entry("s").items;
    expect(plan.map((i) => i.key).sort()).toEqual(Object.keys(pins).sort());
    for (const i of plan) expect(i.hash).toBe(pins[i.key].hash);
  });

  it("a changed remote item still shows a diff, from the previous snapshot", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "UNIQUE-BODY-123\n" });
    writeSuit("r", "version: 2\nname: r\nskills: [a]\n");
    await reviewRemote();
    writeLibraryFile("skills", "a", { "SKILL.md": "UNIQUE-BODY-456\n" });
    const { printed } = await reviewRemote();
    const text = printed.join("\n");
    expect(text).toContain("- | UNIQUE-BODY-123");
    expect(text).toContain("+ | UNIQUE-BODY-456");
    expect(text).not.toContain("previous detail unknown");
  });

  it("a tampered previous snapshot is a warning, and the previous detail is unknown", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "UNIQUE-BODY-123\n" });
    writeSuit("r", "version: 2\nname: r\nskills: [a]\n");
    await reviewRemote();
    const snap = entry("r").snapshot!;
    const file = path.join(snapshotsDir(), snap.suit, snap.id, "trees", "skills", "a", "SKILL.md");
    makeWritableRecursive(path.join(snapshotsDir(), snap.suit, snap.id));
    fs.writeFileSync(file, "tampered\n");
    writeLibraryFile("skills", "a", { "SKILL.md": "UNIQUE-BODY-456\n" });
    const { printed, warnings } = await reviewRemote();
    expect(printed.join("\n")).toContain("previous detail unknown");
    expect(printed.join("\n")).not.toContain("tampered");
    expect(warnings.some((w) => w.includes("previous snapshot") && w.includes(snap.id))).toBe(true);
  });
});
