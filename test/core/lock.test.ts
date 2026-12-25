import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DepRecord } from "../../src/core/deps/detect.js";
import { lockFilePath } from "../../src/core/home.js";
import {
  commitSuitLock,
  LockConflictError,
  LockUnreadableError,
  originOf,
  readLockV2,
  recordLocalOrigin,
  recordRemoteOrigin,
  revisionOf,
  type LockFileV2,
  type Origin,
  type SuitLock,
} from "../../src/core/lock.js";
import { reviewedLocal, useTempHome } from "./helpers.js";

const H = "a".repeat(64);
const entry = (over: Partial<Omit<SuitLock, "revision">> = {}): Omit<SuitLock, "revision"> => ({
  origin: { kind: "unknown" } as Origin,
  sourceManifestHash: H,
  items: {},
  deps: [],
  inactive: [],
  ...over,
});

function writeRaw(doc: unknown): void {
  fs.writeFileSync(lockFilePath(), typeof doc === "string" ? doc : JSON.stringify(doc));
}

/** A lock with one suit `a` whose entry is `{revision: 1, ...entry(), ...over}`. */
function lockWith(over: Record<string, unknown>): LockFileV2 {
  return { version: 2, suits: { a: { revision: 1, ...entry(), ...over } as SuitLock } };
}

const ociDep: DepRecord = {
  key: "dep:mcp:x:oci:ghcr.io/o/img@sha256:" + "b".repeat(64),
  owner: "mcp:x",
  kind: "oci",
  spec: "ghcr.io/o/img@sha256:" + "b".repeat(64),
  digest: "sha256:" + "b".repeat(64),
  status: "pinned",
};
const npmDep: DepRecord = {
  key: "dep:mcp:y:npm:pkg@1.0.0",
  owner: "mcp:y",
  kind: "npm",
  spec: "pkg@1.0.0",
  name: "pkg",
  version: "1.0.0",
  status: "pinned",
  artifact: { id: "0123456789abcdef0123456789abcdef", treeHash: "c".repeat(64), entry: "node_modules/.bin/pkg" },
};
const hostDep: DepRecord = {
  key: "dep:mcp:z:host:python",
  owner: "mcp:z",
  kind: "host",
  spec: "python",
  status: "pinned",
  launchPath: "/home/u/venv/bin/python",
  resolvedPath: "/usr/lib/python3.12/bin/python3.12",
};
/** Milestone 1's `script` kind (D5 removed it). */
const oldScriptDep = {
  key: "dep:hook:h1:script:/opt/x.sh",
  owner: "hook:h1",
  kind: "script",
  spec: "/opt/x.sh",
  status: "pinned",
  resolvedPath: "/opt/x.sh",
  contentSha256: "d".repeat(64),
};

describe("lock v2", () => {
  const home = useTempHome();

  it("missing vs unreadable vs structurally invalid (Review Focus 2)", () => {
    expect(readLockV2()).toEqual({ state: "missing" });
    fs.writeFileSync(lockFilePath(), '{"version":2,"suits":{"a":');
    expect(readLockV2().state).toBe("unreadable");
    fs.writeFileSync(
      lockFilePath(),
      JSON.stringify({
        version: 2,
        suits: { a: { ...entry(), revision: 1, origin: { kind: "local", createdBy: "suit new" }, snapshot: { suit: "../x", id: "1", digest: "zz" } } },
      }),
    );
    expect(readLockV2().state).toBe("unreadable");
    expect(originOf(readLockV2(), "a")).toBe("unknown");
    expect(revisionOf(readLockV2(), "a")).toBeNull();
    // An empty file is unreadable, never an empty valid lock.
    fs.writeFileSync(lockFilePath(), "");
    expect(readLockV2().state).toBe("unreadable");
  });

  it("unreadable carries an error message", () => {
    writeRaw("garbage");
    const r = readLockV2();
    expect(r.state).toBe("unreadable");
    if (r.state !== "unreadable") throw new Error("expected unreadable");
    expect(r.error.length).toBeGreaterThan(0);
    expect(home()).toBe(path.dirname(lockFilePath()));
  });

  it("each structural rule makes the lock unreadable", () => {
    const bad: [string, unknown][] = [
      ["version 1", { version: 1, suits: {} }],
      ["no suits", { version: 2 }],
      ["suits is an array", { version: 2, suits: [] }],
      ["bad suit name", { version: 2, suits: { "../x": { revision: 1, ...entry() } } }],
      ["negative revision", lockWith({ revision: -1 })],
      ["fractional revision", lockWith({ revision: 1.5 })],
      ["string revision", lockWith({ revision: "1" })],
      ["origin kind", lockWith({ origin: { kind: "trusted" } })],
      ["local createdBy", lockWith({ origin: { kind: "local", createdBy: "someone" } })],
      ["remote without source", lockWith({ origin: { kind: "remote" } })],
      ["remote ref not a string", lockWith({ origin: { kind: "remote", source: "s", ref: 1 } })],
      ["short manifest hash", lockWith({ sourceManifestHash: "a".repeat(63) })],
      ["uppercase manifest hash", lockWith({ sourceManifestHash: "A".repeat(64) })],
      ["item hash", lockWith({ items: { "skills:s": { hash: "x", restriction: false, approvedAt: "t", via: "prompt" } } })],
      ["item via", lockWith({ items: { "skills:s": { hash: H, restriction: false, approvedAt: "t", via: "bulk" } } })],
      ["item restriction", lockWith({ items: { "skills:s": { hash: H, restriction: "no", approvedAt: "t", via: "prompt" } } })],
      ["deps not a list", lockWith({ deps: {} })],
      ["dep kind script (D5: a milestone 1 lock)", lockWith({ deps: [oldScriptDep] })],
      ["dep treeHash", lockWith({ deps: [{ ...npmDep, artifact: { ...npmDep.artifact, treeHash: "nothex" } }] })],
      ["dep kind", lockWith({ deps: [{ ...npmDep, kind: "cargo" }] })],
      ["dep launchPath", lockWith({ deps: [{ ...hostDep, launchPath: 7 }] })],
      ["dep floating not true", lockWith({ deps: [{ ...npmDep, floating: false }] })],
      ["dep closureChange not lists", lockWith({ deps: [{ ...npmDep, closureChange: { added: "dep@1.0.1", removed: [] } }] })],
      ["dep status", lockWith({ deps: [{ ...npmDep, status: "loose" }] })],
      ["inactive entry", lockWith({ inactive: [{ key: "mcp:x" }] })],
      ["snapshot suit", lockWith({ snapshot: { suit: "../x", id: "1", digest: H } })],
      ["snapshot id", lockWith({ snapshot: { suit: "a", id: "a/b", digest: H } })],
      ["snapshot digest", lockWith({ snapshot: { suit: "a", id: "1", digest: "zz" } })],
    ];
    for (const [label, doc] of bad) {
      writeRaw(doc);
      expect({ label, state: readLockV2().state }).toEqual({ label, state: "unreadable" });
    }
  });

  it("accepts a full valid lock; the 64-hex rule skips oci digests and artifact ids", () => {
    const doc: LockFileV2 = {
      version: 2,
      suits: {
        a: {
          revision: 3,
          origin: { kind: "remote", source: "https://example.com/suits.git", ref: "main", commit: "abc" },
          sourceManifestHash: H,
          items: { "skills:s": { hash: H, restriction: true, approvedAt: "2026-12-01T00:00:00.000Z", via: "prompt" } },
          deps: [
            ociDep,
            npmDep,
            hostDep,
            { ...npmDep, key: "dep:mcp:w:npm:pkg", spec: "pkg", floating: true, closureChange: { added: ["dep@1.0.1"], removed: ["dep@1.0.0"] } },
            { key: "dep:mcp:v:npm:pkg", owner: "mcp:v", kind: "npm", spec: "pkg", name: "pkg", status: "floating", floating: true },
          ],
          inactive: [{ key: "mcp:z", reason: "literal secret" }],
          snapshot: { suit: "a", id: "20261201-1", digest: "e".repeat(64) },
        },
      },
    };
    writeRaw(doc);
    expect(readLockV2()).toEqual({ state: "ok", lock: doc });
    expect(originOf(readLockV2(), "a")).toBe("remote");
    expect(revisionOf(readLockV2(), "a")).toBe(3);
    expect(originOf(readLockV2(), "missing-suit")).toBe("unknown");
    expect(revisionOf(readLockV2(), "missing-suit")).toBeNull();
  });

  it("the lock accepts every new via on reopen", () => {
    const vias = ["prompt", "yes", "local-origin", "restrict-only", "local-batch", "refused", "refused-noninteractive"] as const;
    const items: SuitLock["items"] = {};
    for (const via of vias) items[`skills:${via}`] = { hash: H, restriction: false, approvedAt: "t", via };
    commitSuitLock("a", null, entry({ items }));
    const read = readLockV2();
    expect(read.state).toBe("ok");
    if (read.state !== "ok") return;
    expect(Object.values(read.lock.suits.a.items).map((i) => i.via)).toEqual([...vias]);
  });

  it("an empty sourceManifestHash is valid only in the pre-review local entry (C7)", () => {
    const pre = { revision: 0, origin: { kind: "local", createdBy: "migrate" }, sourceManifestHash: "", items: {}, deps: [], inactive: [] };
    writeRaw({ version: 2, suits: { a: pre } });
    expect(readLockV2().state).toBe("ok");
    expect(originOf(readLockV2(), "a")).toBe("local");
    expect(revisionOf(readLockV2(), "a")).toBe(0);

    const variants: [string, Record<string, unknown>][] = [
      ["revision 1", { revision: 1 }],
      ["unknown origin", { origin: { kind: "unknown" } }],
      ["with items", { items: { "skills:s": { hash: H, restriction: false, approvedAt: "t", via: "prompt" } } }],
      ["with deps", { deps: [hostDep] }],
      ["with snapshot", { snapshot: { suit: "a", id: "1", digest: H } }],
    ];
    for (const [label, over] of variants) {
      writeRaw({ version: 2, suits: { a: { ...pre, ...over } } });
      expect({ label, state: readLockV2().state }).toEqual({ label, state: "unreadable" });
    }

    // What a rename keeps: a refusal, and what a review left out.
    const item = (via: string) => ({ hash: H, restriction: false, approvedAt: "t", via });
    const marked = { inactive: [{ key: "skills:s", reason: "r" }], items: { "skills:s": item("prompt"), "mcp:m": item("refused") } };
    writeRaw({ version: 2, suits: { a: { ...pre, ...marked } } });
    expect(readLockV2().state).toBe("ok");
  });

  it("the lock holds no file text", async () => {
    await reviewedLocal("s", "skills: [a]\n", { a: "UNIQUE-BODY-123" });
    const text = fs.readFileSync(lockFilePath(), "utf8");
    expect(text).not.toContain("UNIQUE-BODY-123");
    const read = readLockV2();
    if (read.state !== "ok") throw new Error(read.state);
    expect(Object.keys(read.lock.suits.s.items["skills:a"]).sort()).toEqual(["approvedAt", "hash", "restriction", "via"]);
  });

  it("a read ignores a stored detail, and the next write drops it", () => {
    const old = { hash: H, detail: "OLD-FILE-TEXT", restriction: false, approvedAt: "t", via: "prompt" };
    writeRaw({ version: 2, suits: { a: { revision: 1, ...entry(), items: { "skills:s": old } }, b: { revision: 1, ...entry() } } });
    const read = readLockV2();
    if (read.state !== "ok") throw new Error(read.state);
    expect(read.lock.suits.a.items["skills:s"]).toEqual({ hash: H, restriction: false, approvedAt: "t", via: "prompt" });
    commitSuitLock("b", 1, entry());
    expect(fs.readFileSync(lockFilePath(), "utf8")).not.toContain("OLD-FILE-TEXT");
  });

  it("never overwrites an unreadable lock", () => {
    fs.writeFileSync(lockFilePath(), "garbage");
    expect(() => commitSuitLock("a", null, entry())).toThrow(LockUnreadableError);
    expect(fs.readFileSync(lockFilePath(), "utf8")).toBe("garbage");
    expect(() => recordLocalOrigin("a", "suit new")).toThrow(LockUnreadableError);
    expect(fs.readFileSync(lockFilePath(), "utf8")).toBe("garbage");
    try {
      commitSuitLock("a", null, entry());
    } catch (err) {
      expect((err as LockUnreadableError).file).toBe(lockFilePath());
    }
  });

  it("compare-and-set refuses a stale writer (Review Focus 2)", () => {
    const r1 = commitSuitLock("a", null, entry());
    expect(r1).toBe(1);
    const r2 = commitSuitLock("a", r1, entry({ inactive: [{ key: "mcp:x", reason: "r" }] }));
    expect(r2).toBe(2);
    expect(() => commitSuitLock("a", r1, entry())).toThrow(LockConflictError);
    expect(() => commitSuitLock("a", null, entry())).toThrow(LockConflictError);
    const read = readLockV2();
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.lock.suits.a.inactive).toEqual([{ key: "mcp:x", reason: "r" }]);
    expect(read.lock.suits.a.revision).toBe(2);
    try {
      commitSuitLock("a", r1, entry());
    } catch (err) {
      expect(err).toBeInstanceOf(LockConflictError);
      const e = err as LockConflictError;
      expect([e.suit, e.expected, e.actual]).toEqual(["a", 1, 2]);
    }
    // A writer expecting an entry that does not exist is refused too.
    expect(() => commitSuitLock("b", 1, entry())).toThrow(LockConflictError);
  });

  it("replaces the entry whole, keeps other suits, omits absent optionals, leaves no temp file", () => {
    commitSuitLock("a", null, entry({ snapshot: { suit: "a", id: "1", digest: H }, inactive: [{ key: "k", reason: "r" }] }));
    commitSuitLock("b", null, entry());
    const r = commitSuitLock("a", 1, entry());
    expect(r).toBe(2);
    const read = readLockV2();
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.lock.suits.a).toEqual({ revision: 2, ...entry() });
    expect("snapshot" in read.lock.suits.a).toBe(false);
    expect(read.lock.suits.b.revision).toBe(1);
    // The temp file is `.suit.lock.<pid>.<random>.tmp`: any name mentioning the lock but the lock itself is left over.
    expect(fs.readdirSync(home()).filter((n) => n.includes("suit.lock") && n !== "suit.lock")).toEqual([]);
    expect(fs.readdirSync(home()).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("a symlinked or non-regular suit.lock is unreadable and never replaced (I6)", () => {
    commitSuitLock("a", null, entry());
    const real = path.join(home(), "elsewhere.json");
    fs.renameSync(lockFilePath(), real);
    const before = fs.readFileSync(real, "utf8");
    fs.symlinkSync(real, lockFilePath());
    const read = readLockV2();
    expect(read.state).toBe("unreadable");
    expect((read as { error: string }).error).toContain("regular file");
    expect(() => commitSuitLock("a", 1, entry())).toThrow(LockUnreadableError);
    expect(fs.lstatSync(lockFilePath()).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, "utf8")).toBe(before);
    // A dangling link is not "missing": still unreadable, still not replaced.
    fs.rmSync(real);
    expect(readLockV2().state).toBe("unreadable");
    expect(() => recordLocalOrigin("b", "suit new")).toThrow(LockUnreadableError);
    expect(fs.lstatSync(lockFilePath()).isSymbolicLink()).toBe(true);
    // A directory in its place too.
    fs.rmSync(lockFilePath());
    fs.mkdirSync(lockFilePath());
    expect(readLockV2().state).toBe("unreadable");
    expect(() => commitSuitLock("a", null, entry())).toThrow(LockUnreadableError);
  });

  it("a host record's launchPath round-trips through a commit", () => {
    commitSuitLock("a", null, entry({ deps: [hostDep] }));
    const read = readLockV2();
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.lock.suits.a.deps).toEqual([hostDep]);
  });

  it("refuses to write an entry that would not read back", () => {
    expect(() => commitSuitLock("a", null, entry({ sourceManifestHash: "" }))).toThrow(/sourceManifestHash/);
    expect(() => commitSuitLock("a", null, entry({ snapshot: { suit: "a", id: "1", digest: "zz" } }))).toThrow(/digest/);
    expect(fs.existsSync(lockFilePath())).toBe(false);
  });

  it("local origin only for a new entry", () => {
    recordLocalOrigin("n", "suit new");
    expect(originOf(readLockV2(), "n")).toBe("local");
    expect(revisionOf(readLockV2(), "n")).toBe(0);
    const read = readLockV2();
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.lock.suits.n).toEqual({
      revision: 0,
      origin: { kind: "local", createdBy: "suit new" },
      sourceManifestHash: "",
      items: {},
      deps: [],
      inactive: [],
    });
    commitSuitLock("u", null, entry());
    expect(() => recordLocalOrigin("u", "suit new")).toThrow(/already/);
    expect(() => recordLocalOrigin("n", "migrate")).toThrow(/already/);
    // The first review commits on top of the pre-review entry.
    expect(commitSuitLock("n", 0, entry({ origin: { kind: "local", createdBy: "suit new" } }))).toBe(1);
    expect(originOf(readLockV2(), "n")).toBe("local");
  });

  it("remote origin only for a new entry, with its ref when one was named (Task 16)", () => {
    recordRemoteOrigin("r", "github:x/y");
    recordRemoteOrigin("rr", "github:x/y", "v1");
    const read = readLockV2();
    if (read.state !== "ok") throw new Error("expected ok");
    expect(read.lock.suits.r).toEqual({ revision: 0, origin: { kind: "remote", source: "github:x/y" }, sourceManifestHash: "", items: {}, deps: [], inactive: [] });
    expect(read.lock.suits.rr.origin).toEqual({ kind: "remote", source: "github:x/y", ref: "v1" });
    expect(() => recordRemoteOrigin("r", "github:x/z")).toThrow(/already/);
    expect(() => recordLocalOrigin("r", "migrate")).toThrow(/already/);
    expect(commitSuitLock("r", 0, entry({ origin: { kind: "remote", source: "github:x/y" } }))).toBe(1);
  });
});

describe("lock v2 pins from an app", () => {
  it('a lock with from:"app" loads, and an unknown extra field does too', async () => {
    await reviewedLocal("s", "skills: [a]\n", { a: "x" });
    const doc = JSON.parse(fs.readFileSync(lockFilePath(), "utf8"));
    doc.suits.s.items["skills:a"].from = "app";
    doc.suits.s.items["skills:a"].somethingLater = { n: 1 };
    fs.writeFileSync(lockFilePath(), JSON.stringify(doc));
    const read = readLockV2();
    expect(read.state).toBe("ok");
    expect(read.state === "ok" && read.lock.suits.s.items["skills:a"].from).toBe("app");
  });
});
