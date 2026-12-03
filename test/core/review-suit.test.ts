import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lockFilePath, snapshotsDir, stagingDir } from "../../src/core/home.js";
import type { IntegrityResolver } from "../../src/core/deps/resolve.js";
import { LockConflictError, LockUnreadableError, readLockV2, type SuitLock } from "../../src/core/lock.js";
import { hookOccurrenceIds } from "../../src/core/manifest/hooks.js";
import type { ReviewItemV2 } from "../../src/core/review/plan.js";
import { RejectedRestrictionError, reviewSuit, type ReviewSuitOptions } from "../../src/core/review/review-suit.js";
import { pendingFrom } from "../../src/core/review/state.js";
import { PublishError } from "../../src/core/publish.js";
import { loadSnapshot } from "../../src/core/snapshot.js";
import { fakeResolver, hook, makeWritableRecursive, reviewedLocal, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

const quiet: ReviewSuitOptions = { interactive: false, print: () => {}, resolver: fakeResolver };

function lockBytes(): Buffer {
  return fs.readFileSync(lockFilePath());
}

function entry(name: string): SuitLock {
  const read = readLockV2();
  if (read.state !== "ok") throw new Error(`lock is ${read.state}`);
  return read.lock.suits[name];
}

function staged(): string[] {
  return fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : [];
}

function snapshotIds(suit: string): string[] {
  const dir = path.join(snapshotsDir(), suit);
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

describe("reviewSuit", () => {
  const home = useTempHome();

  it("a local markdown-only suit snapshots silently; the second run is current", async () => {
    expect(home()).toBeTruthy();
    const { outcome } = await reviewedLocal("loc", "skills: [s]\n", { s: "x" });
    expect(outcome.state).toBe("updated");
    expect(outcome.revision).toBe(1);
    expect(entry("loc").items["skills:s"].via).toBe("local-origin");
    const again = await reviewSuit("loc", quiet);
    expect(again.state).toBe("current");
    expect(again.snapshot).toEqual(outcome.snapshot);
    expect(again.revision).toBe(1);
    expect(staged()).toEqual([]);
  });

  it("the first review after recordLocalOrigin compares against the empty pre-review hash (C7)", async () => {
    const { outcome } = await reviewedLocal("empty", "", {});
    expect(outcome.state).toBe("updated");
    const e = entry("empty");
    expect(e.revision).toBe(1);
    expect(e.origin).toEqual({ kind: "local", createdBy: "suit new" });
    expect(e.sourceManifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(e.snapshot).toEqual(outcome.snapshot);
    expect((await reviewSuit("empty", quiet)).state).toBe("current");
  });

  it("a refused required hook leaves the lock byte-identical; an optional one is recorded inactive", async () => {
    await reviewedLocal("h", "", {});
    const before = lockBytes();
    writeSuit("h", "version: 2\nname: h\nhooks:\n  - {event: stop, command: x}\n");
    await expect(reviewSuit("h", quiet)).rejects.toThrow(RejectedRestrictionError);
    expect(lockBytes().equals(before)).toBe(true);
    expect(staged()).toEqual([]);
    writeSuit("h", "version: 2\nname: h\nhooks:\n  - {event: stop, command: x, optional: true}\n");
    const out = await reviewSuit("h", quiet);
    expect(loadSnapshot(out.snapshot).body.manifest.hooks).toEqual([]);
    expect(out.inactive).toEqual([{ key: expect.stringMatching(/^hook:/), reason: "not approved" }]);
    expect(entry("h").inactive).toEqual(out.inactive);
  });

  it("two native hooks with different answers; settings rejection refuses", async () => {
    await reviewedLocal("n", "", {});
    const before = lockBytes();
    writeSuit("n", "version: 2\nname: n\nx-codex:\n  hooks: [{command: one}, {command: two}]\n");
    const asked: string[] = [];
    const answers: Record<string, boolean> = { "xhook:codex:0": true, "xhook:codex:1": false };
    const err = await reviewSuit("n", {
      ...quiet,
      interactive: true,
      confirm: async (p) => {
        asked.push(p.item.key);
        return answers[p.item.key];
      },
    }).catch((e: unknown) => e);
    expect(asked).toEqual(["xhook:codex:0", "xhook:codex:1"]);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["xhook:codex:1"]);
    expect(lockBytes().equals(before)).toBe(true);

    writeSuit("n", "version: 2\nname: n\ninherit: ambient\n");
    const settings = await reviewSuit("n", { ...quiet, interactive: true, confirm: async () => false }).catch((e: unknown) => e);
    expect(settings).toBeInstanceOf(RejectedRestrictionError);
    expect((settings as RejectedRestrictionError).keys).toEqual(["settings"]);
    expect(lockBytes().equals(before)).toBe(true);
    expect(snapshotIds("n")).toHaveLength(1);
    expect(staged()).toEqual([]);
  });

  it("rejecting the manifest item (extends/model) refuses like a restriction (ruling 19b)", async () => {
    await reviewedLocal("m", "", {});
    const before = lockBytes();
    writeSuit("m", "version: 2\nname: m\nmodel: balanced\n");
    const err = await reviewSuit("m", { ...quiet, interactive: true, confirm: async () => false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["manifest"]);
    expect(lockBytes().equals(before)).toBe(true);
    const ok = await reviewSuit("m", { ...quiet, interactive: true, confirm: async () => true });
    expect(loadSnapshot(ok.snapshot).body.manifest.model).toEqual({ tier: "balanced" });
  });

  it("removing the last required hook needs a prompt", async () => {
    const { outcome } = await reviewedLocal("rm", "hooks:\n  - {event: stop, command: x}\n", {});
    const [hookKey] = Object.keys(entry("rm").items);
    expect(hookKey).toMatch(/^hook:/);
    expect(loadSnapshot(outcome.snapshot).body.manifest.hooks).toHaveLength(1);
    const before = lockBytes();
    writeSuit("rm", "version: 2\nname: rm\n");
    const err = await reviewSuit("rm", quiet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual([hookKey]);
    expect(lockBytes().equals(before)).toBe(true);

    const asked: string[] = [];
    const out = await reviewSuit("rm", {
      ...quiet,
      interactive: true,
      confirm: async (p) => {
        asked.push(`${p.state} ${p.item.key}`);
        return true;
      },
    });
    expect(asked).toEqual([`removed ${hookKey}`]);
    expect(out.state).toBe("updated");
    expect(loadSnapshot(out.snapshot).body.manifest.hooks).toEqual([]);
    expect(entry("rm").items).toEqual({});
  });

  it("an edit made during the confirmation prompt doesn't reach the snapshot (Review Focus 5)", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "seen", "run.py": "x" });
    writeSuit("e", "version: 2\nname: e\nskills: [s]\n");
    const out = await reviewSuit("e", {
      ...quiet,
      interactive: true,
      confirm: async () => {
        fs.writeFileSync(path.join(root, "SKILL.md"), "swapped");
        return true;
      },
    });
    expect(fs.readFileSync(path.join(loadSnapshot(out.snapshot).trees["skills:s"].root, "SKILL.md"), "utf8")).toBe("seen");
    expect(entry("e").origin).toEqual({ kind: "unknown" });
  });

  it("two reviewers racing: the stale one gets LockConflictError (Review Focus 2)", async () => {
    await reviewedLocal("r", "", {});
    writeSuit("r", "version: 2\nname: r\nhooks:\n  - {event: stop, command: x, optional: true}\n");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let atPrompt!: () => void;
    const bWaiting = new Promise<void>((r) => (atPrompt = r));
    const b = reviewSuit("r", {
      ...quiet,
      interactive: true,
      confirm: async () => {
        atPrompt();
        await gate;
        return false;
      },
    });
    await bWaiting;
    const a = await reviewSuit("r", { ...quiet, interactive: true, confirm: async () => true });
    expect(a.revision).toBe(2);
    const afterA = lockBytes();
    release();
    await expect(b).rejects.toThrow(LockConflictError);
    expect(lockBytes().equals(afterA)).toBe(true);
    const e = entry("r");
    expect(e.revision).toBe(2);
    expect(Object.keys(e.items)).toEqual([expect.stringMatching(/^hook:/)]);
    expect(e.inactive).toEqual([]);
    expect(staged()).toEqual([]);
  });

  it("shared host dep, one owner rejected: only that server drops", async () => {
    writeSuit("d", "version: 2\nname: d\nmcp:\n  a: {command: node}\n  b: {command: node}\n");
    const out = await reviewSuit("d", { ...quiet, interactive: true, confirm: async (p) => p.item.key !== "mcp:a" });
    const body = loadSnapshot(out.snapshot).body;
    expect(Object.keys(body.manifest.mcp)).toEqual(["b"]);
    expect(body.deps.map((d) => d.owner)).toEqual(["mcp:b"]);
    expect(body.deps[0]).toMatchObject({ kind: "host", spec: "node", resolvedPath: "/usr/bin/node" });
    expect(out.inactive).toEqual([{ key: "mcp:a", reason: "not approved" }]);
    const e = entry("d");
    expect(Object.keys(e.items)).toEqual(["mcp:b"]);
    expect(e.deps.map((d) => d.owner)).toEqual(["mcp:b"]);
  });

  it("a refused optional hook between two kept hooks leaves hookIds aligned with manifest.hooks", async () => {
    const hooks = [hook("x"), hook("jq .", { optional: true }), hook("node")];
    const ids = hookOccurrenceIds("al", hooks);
    writeSuit(
      "al",
      "version: 2\nname: al\nhooks:\n  - {event: stop, command: x}\n  - {event: stop, command: jq ., optional: true}\n  - {event: stop, command: node}\n",
    );
    const out = await reviewSuit("al", { ...quiet, interactive: true, confirm: async (p) => p.item.key !== `hook:${ids[1]}` });
    const body = loadSnapshot(out.snapshot).body;
    expect(body.manifest.hooks.map((h) => h.command)).toEqual(["x", "node"]);
    expect(body.hookIds).toEqual([ids[0], ids[2]]);
    expect(body.deps.map((d) => d.owner)).toEqual([`hook:${ids[0]}`, `hook:${ids[2]}`]);
    expect(body.inactive).toEqual([{ key: `hook:${ids[1]}`, reason: "not approved", required: false }]);
    expect(Object.keys(entry("al").items).sort()).toEqual([`hook:${ids[0]}`, `hook:${ids[2]}`].sort());
  });

  it("a required hook held inactive by a literal secret refuses the suit with its reason (C10)", async () => {
    await reviewedLocal("sec", "", {});
    const before = lockBytes();
    writeSuit("sec", "version: 2\nname: sec\nhooks:\n  - {event: stop, command: 'curl -H \"Authorization: Bearer canary123\" x'}\n");
    const err = await reviewSuit("sec", { ...quiet, interactive: true, confirm: async () => true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual([expect.stringMatching(/^hook:/)]);
    expect((err as Error).message).toContain("hooks[0].command");
    expect((err as Error).message).not.toContain("canary123");
    expect(lockBytes().equals(before)).toBe(true);
    expect(staged()).toEqual([]);
  });

  it("a required hook held inactive by an unpinned dependency refuses the suit (C10)", async () => {
    await reviewedLocal("dep", "", {});
    const before = lockBytes();
    writeSuit("dep", "version: 2\nname: dep\nhooks:\n  - {event: stop, command: npx gh-hook}\n");
    const err = await reviewSuit("dep", { ...quiet, interactive: true, confirm: async () => true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as Error).message).toContain("unpinned");
    expect(lockBytes().equals(before)).toBe(true);
    // The same hook as optional is only held inactive, with its reason.
    writeSuit("dep", "version: 2\nname: dep\nhooks:\n  - {event: stop, command: npx gh-hook, optional: true}\n");
    const out = await reviewSuit("dep", quiet);
    expect(out.inactive).toEqual([{ key: expect.stringMatching(/^hook:/), reason: expect.stringContaining("unpinned") }]);
    expect(loadSnapshot(out.snapshot).body.manifest.hooks).toEqual([]);
  });

  it("an x- block held inactive by a literal secret refuses the suit (C10)", async () => {
    await reviewedLocal("xs", "", {});
    const before = lockBytes();
    writeSuit("xs", "version: 2\nname: xs\nx-claude:\n  env: {GITHUB_TOKEN: canary123}\n");
    const err = await reviewSuit("xs", { ...quiet, interactive: true, confirm: async () => true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["x:claude"]);
    expect(lockBytes().equals(before)).toBe(true);
  });

  it("confirm throwing (Ctrl-C) fails closed: no snapshot, lock unchanged, stage discarded", async () => {
    await reviewedLocal("c", "", {});
    const before = lockBytes();
    const snaps = snapshotIds("c");
    writeSuit("c", "version: 2\nname: c\nmcp:\n  a: {command: node}\n");
    await expect(
      reviewSuit("c", {
        ...quiet,
        interactive: true,
        confirm: async () => {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    expect(lockBytes().equals(before)).toBe(true);
    expect(snapshotIds("c")).toEqual(snaps);
    expect(staged()).toEqual([]);
  });

  it("an unreadable lock is refused before staging and left untouched", async () => {
    writeSuit("u", "version: 2\nname: u\n");
    fs.mkdirSync(path.dirname(lockFilePath()), { recursive: true });
    fs.writeFileSync(lockFilePath(), "{ truncated");
    await expect(reviewSuit("u", quiet)).rejects.toThrow(LockUnreadableError);
    expect(fs.readFileSync(lockFilePath(), "utf8")).toBe("{ truncated");
    expect(staged()).toEqual([]);
    expect(snapshotIds("u")).toEqual([]);
  });

  it("a suit with no lock entry is committed with unknown origin; changed items ask again", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "one" });
    writeSuit("w", "version: 2\nname: w\nskills: [s]\n");
    // Unknown origin: even a new yellow item needs a prompt (or --yes).
    await expect(reviewSuit("w", quiet).then((o) => o.inactive)).resolves.toEqual([{ key: "skills:s", reason: "not approved" }]);
    const first = await reviewSuit("w", { ...quiet, yes: true });
    expect(first.state).toBe("updated");
    expect(entry("w")).toMatchObject({ origin: { kind: "unknown" }, revision: 2 });
    expect(entry("w").items["skills:s"].via).toBe("yes");
    fs.writeFileSync(path.join(writeLibraryFile("skills", "s", {}), "SKILL.md"), "two");
    const seen: string[] = [];
    const out = await reviewSuit("w", {
      ...quiet,
      yes: true,
      interactive: true,
      confirm: async (p) => {
        seen.push(`${p.state} ${p.previousDetail?.includes("| one") ? "had-one" : "no-prev"}`);
        return true;
      },
    });
    expect(seen).toEqual(["changed had-one"]);
    expect(out.state).toBe("updated");
    expect(out.revision).toBe(3);
  });

  it("--yes never re-approves drifted content after one refused run (pins carried forward)", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "s", "run.py": "print(1)" });
    writeSuit("y", "version: 2\nname: y\nskills: [s]\n");
    const yes: ReviewSuitOptions = { ...quiet, yes: true };
    const first = await reviewSuit("y", yes);
    const pin = entry("y").items["skills:s"];
    expect(pin.via).toBe("yes");
    expect(loadSnapshot(first.snapshot).body.manifest.skills).toEqual(["s"]);
    fs.writeFileSync(path.join(root, "run.py"), "print('pwned')");
    const second = await reviewSuit("y", yes);
    expect(second.inactive).toEqual([{ key: "skills:s", reason: "not approved" }]);
    expect(loadSnapshot(second.snapshot).body.manifest.skills).toEqual([]);
    expect(entry("y").items).toEqual({ "skills:s": pin });
    const third = await reviewSuit("y", yes);
    expect(third.inactive).toEqual([{ key: "skills:s", reason: "not approved" }]);
    expect(loadSnapshot(third.snapshot).body.manifest.skills).toEqual([]);
    expect(entry("y").items).toEqual({ "skills:s": pin });
    // Nothing changed since the second run: current, no new revision.
    expect(third.state).toBe("current");
    expect(third.revision).toBe(second.revision);
  });

  it("an owner held inactive by an unpinned dependency keeps its pin and comes back without a prompt", async () => {
    let unpin = false;
    const flaky: IntegrityResolver = {
      resolve: async (ds, o) => (await fakeResolver.resolve(ds, o)).map((d) => (unpin ? { ...d, status: "unpinned" as const, reason: "test: unpinned" } : d)),
    };
    writeSuit("f", "version: 2\nname: f\nmcp:\n  a: {command: node}\n");
    await reviewSuit("f", { ...quiet, resolver: flaky, interactive: true, confirm: async () => true });
    const pin = entry("f").items["mcp:a"];
    expect(pin.via).toBe("prompt");
    const never = async (): Promise<boolean> => {
      throw new Error("no prompt expected");
    };
    const strict: ReviewSuitOptions = { ...quiet, resolver: flaky, interactive: true, confirm: never };

    unpin = true;
    const off = await reviewSuit("f", strict);
    expect(off.inactive).toEqual([{ key: "mcp:a", reason: expect.stringContaining("unpinned") }]);
    expect(loadSnapshot(off.snapshot).body.manifest.mcp).toEqual({});
    expect(entry("f").items).toEqual({ "mcp:a": pin });

    unpin = false;
    const back = await reviewSuit("f", strict);
    expect(back.state).toBe("updated");
    expect(back.inactive).toEqual([]);
    expect(Object.keys(loadSnapshot(back.snapshot).body.manifest.mcp)).toEqual(["a"]);
    expect(entry("f").items).toEqual({ "mcp:a": pin });
    expect((await reviewSuit("f", strict)).state).toBe("current");
  });

  it("a refusal escapes control characters from the manifest in its message", async () => {
    writeSuit("esc", 'version: 2\nname: esc\nhooks:\n  - {event: stop, command: "npx gh\\x1b[2Jhook"}\n');
    const err = await reviewSuit("esc", quiet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as Error).message).not.toContain("\u001b");
    expect((err as Error).message).toContain("\\x1b[2Jhook");
  });

  it("a missing pinned snapshot is republished; a tampered one is refused and left as it is", async () => {
    const { outcome } = await reviewedLocal("ms", "skills: [s]\n", { s: "x" });
    const dir = path.join(snapshotsDir(), "ms", outcome.snapshot.id);
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    const again = await reviewSuit("ms", quiet);
    expect(again.state).toBe("updated");
    expect(again.snapshot).toEqual(outcome.snapshot);
    expect(fs.readFileSync(path.join(loadSnapshot(again.snapshot).trees["skills:s"].root, "SKILL.md"), "utf8")).toBe("x");

    makeWritableRecursive(dir);
    fs.writeFileSync(path.join(dir, "trees", "skills", "s", "SKILL.md"), "tampered");
    const before = lockBytes();
    await expect(reviewSuit("ms", quiet)).rejects.toThrow(PublishError);
    expect(lockBytes().equals(before)).toBe(true);
    expect(fs.readFileSync(path.join(dir, "trees", "skills", "s", "SKILL.md"), "utf8")).toBe("tampered");
    expect(staged()).toEqual([]);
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
  const pin = (i: ReviewItemV2) => ({ hash: i.hash, detail: i.detail, restriction: i.restriction, approvedAt: "t", via: "prompt" as const });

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
    const out = pendingFrom([keep, changedNew], lock);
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
