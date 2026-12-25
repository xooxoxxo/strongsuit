import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { depsDir, lockFilePath, snapshotsDir, stagingDir } from "../../src/core/home.js";
import { fakeRegistry, type FakeRegistry } from "./fixtures/fake-registry.js";
import { CLOSURE_CHANGED, defaultResolver, type IntegrityResolver } from "../../src/core/deps/resolve.js";
import type { Pending } from "../../src/core/review/decide.js";
import { LockConflictError, LockUnreadableError, readLockV2, type SuitLock } from "../../src/core/lock.js";
import { hookOccurrenceIds } from "../../src/core/manifest/hooks.js";
import { inspectSuit } from "../../src/core/review/inspect.js";
import { inactiveLines, RejectedRestrictionError, reviewSuit, WAITING, type ReviewSuitOptions } from "../../src/core/review/review-suit.js";
import { reviewState } from "../../src/core/review/state.js";
import { prepare } from "../../src/core/prepare.js";
import { PublishError } from "../../src/core/publish.js";
import { loadSnapshot } from "../../src/core/snapshot.js";
import { fakeResolver, hook, makeFakeAdapter, makeWritableRecursive, outsideDir, reviewedLocal, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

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

/** A suit reviewed once with unknown origin (no lock entry before), every item approved: it is decided one item at a time. */
async function reviewedUnknown(name: string, yamlBody: string): Promise<void> {
  writeSuit(name, `version: 2\nname: ${name}\n${yamlBody}`);
  await reviewSuit(name, { ...quiet, interactive: true, confirm: async () => true });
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
    await reviewedUnknown("n", "");
    const before = lockBytes();
    writeSuit("n", "version: 2\nname: n\nx-codex:\n  hooks: [{command: one}, {command: two}]\n");
    const asked: string[] = [];
    const answers: Record<string, boolean> = { "xhook:codex:n.0": true, "xhook:codex:n.1": false };
    const err = await reviewSuit("n", {
      ...quiet,
      interactive: true,
      confirm: async (p) => {
        asked.push(p.item.key);
        return answers[p.item.key];
      },
    }).catch((e: unknown) => e);
    expect(asked).toEqual(["xhook:codex:n.0", "xhook:codex:n.1"]);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["xhook:codex:n.1"]);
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
    await reviewedUnknown("m", "");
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
    await reviewedUnknown("rm", "hooks:\n  - {event: stop, command: x}\n");
    const [hookKey] = Object.keys(entry("rm").items);
    expect(hookKey).toMatch(/^hook:/);
    expect(loadSnapshot(entry("rm").snapshot!).body.manifest.hooks).toHaveLength(1);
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
    await reviewedUnknown("r", "");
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
    expect(Object.keys(e.items).sort()).toEqual(["mcp:a", "mcp:b"]);
    expect(e.items["mcp:a"].via).toBe("refused");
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
    expect(Object.keys(entry("al").items).sort()).toEqual(ids.map((id) => `hook:${id}`).sort());
    expect(entry("al").items[`hook:${ids[1]}`].via).toBe("refused");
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
    writeSuit("dep", "version: 2\nname: dep\nhooks:\n  - {event: stop, command: npx gh-hook@next}\n");
    const err = await reviewSuit("dep", { ...quiet, interactive: true, confirm: async () => true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as Error).message).toContain("unpinned");
    expect(lockBytes().equals(before)).toBe(true);
    // The same hook as optional is only held inactive, with its reason.
    writeSuit("dep", "version: 2\nname: dep\nhooks:\n  - {event: stop, command: npx gh-hook@next, optional: true}\n");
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

  it.each(["local", "unknown"] as const)("confirm throwing (Ctrl-C) fails closed: no snapshot, lock unchanged, stage discarded (%s origin)", async (origin) => {
    if (origin === "local") await reviewedLocal("c", "", {});
    else await reviewedUnknown("c", "");
    const before = lockBytes();
    const snaps = snapshotIds("c");
    writeSuit("c", "version: 2\nname: c\nmcp:\n  a: {command: node}\n");
    const interrupted = async (): Promise<boolean> => {
      throw new Error("interrupted");
    };
    await expect(reviewSuit("c", { ...quiet, interactive: true, confirm: interrupted, confirmBatch: interrupted })).rejects.toThrow("interrupted");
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

  it("an owner held inactive by an unpinned dependency keeps its pin and comes back only with a yes", async () => {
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
    const asked: string[] = [];
    const back = await reviewSuit("f", { ...strict, confirm: async (p) => (asked.push(p.item.key), true) });
    expect(asked).toEqual(["mcp:a"]);
    expect(back.state).toBe("updated");
    expect(back.inactive).toEqual([]);
    expect(Object.keys(loadSnapshot(back.snapshot).body.manifest.mcp)).toEqual(["a"]);
    expect(entry("f").items["mcp:a"]).toMatchObject({ hash: pin.hash, via: "prompt" });
    expect((await reviewSuit("f", strict)).state).toBe("current");
  });

  it("a refusal escapes control characters from the manifest in its message", async () => {
    // ESC c (a terminal reset) in a package name: no shell syntax, so the name reaches the reason.
    writeSuit("esc", 'version: 2\nname: esc\nhooks:\n  - {event: stop, command: "npx gh\\x1bchook"}\n');
    const err = await reviewSuit("esc", quiet).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as Error).message).not.toContain("\u001b");
    expect((err as Error).message).toContain("\\x1bchook");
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

  describe("local suits (D6)", () => {
    it("the normal suit needs exactly one confirmation on first review", async () => {
      writeLibraryFile("skills", "alpha", { "SKILL.md": "alpha" });
      writeLibraryFile("skills", "beta", { "SKILL.md": "beta", "helper.py": "print(1)" });
      writeLibraryFile("rules", "style", { "style.md": "be brief" });
      // R11: the fake resolver looks an explicit path up for real, so the server is a real executable outside the suit.
      const srv = path.join(outsideDir(), "srv");
      fs.writeFileSync(srv, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(srv, 0o755);
      const body =
        "skills: [alpha, beta]\nrules: [style]\nmcp:\n" +
        "  fetch: {command: uvx, args: [pkg]}\n" +
        "  fs: {command: npx, args: [-y, pkg]}\n" +
        "  local: {command: env, args: [FOO=1, node, server.js]}\n" +
        `  own: {command: ${JSON.stringify(srv)}}\n` +
        "hooks:\n  - {event: stop, command: jq .}\n" +
        "permissions: {shell: prompt, tool_deny: [WebFetch]}\n";
      const confirm = vi.fn(async () => true);
      const confirmBatch = vi.fn(async (_items: Pending[]) => true);
      const { outcome } = await reviewedLocal("coding", body, {}, { confirm, confirmBatch });
      const [hookId] = hookOccurrenceIds("coding", [hook("jq .")]);
      expect(confirm).not.toHaveBeenCalled();
      expect(confirmBatch).toHaveBeenCalledTimes(1);
      expect(confirmBatch.mock.calls[0][0].map((p) => p.item.key)).toEqual(["mcp:fetch", "mcp:fs", "mcp:local", "mcp:own", `hook:${hookId}`]);
      expect(outcome.inactive).toEqual([]);
      const vias = Object.fromEntries(Object.entries(entry("coding").items).map(([k, v]) => [k, v.via]));
      expect(vias).toEqual({
        "skills:alpha": "local-origin",
        "skills:beta": "local-origin",
        "rules:style": "local-origin",
        "mcp:fetch": "local-batch",
        "mcp:fs": "local-batch",
        "mcp:local": "local-batch",
        "mcp:own": "local-batch",
        [`hook:${hookId}`]: "local-batch",
        permissions: "restrict-only",
      });
    });

    it("permissions are compared with the previous snapshot's: narrowing approves itself, widening asks once", async () => {
      await reviewedLocal("pm", "permissions: {shell: prompt, tool_deny: [A]}\n", {});
      const confirmBatch = vi.fn(async () => true);
      const ask: ReviewSuitOptions = { ...quiet, interactive: true, confirmBatch };
      writeSuit("pm", "version: 2\nname: pm\npermissions: {shell: deny, tool_deny: [A, B]}\n");
      await reviewSuit("pm", ask);
      expect(confirmBatch).not.toHaveBeenCalled();
      expect(entry("pm").items.permissions.via).toBe("restrict-only");
      writeSuit("pm", "version: 2\nname: pm\npermissions: {shell: deny, tool_deny: [A]}\n");
      await reviewSuit("pm", ask);
      expect(confirmBatch).toHaveBeenCalledTimes(1);
      expect(entry("pm").items.permissions.via).toBe("local-batch");
      // A previous snapshot that doesn't load: no change counts as narrowing.
      const dir = path.join(snapshotsDir(), "pm", entry("pm").snapshot!.id);
      makeWritableRecursive(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      writeSuit("pm", "version: 2\nname: pm\npermissions: {shell: deny, tool_deny: [A, B]}\n");
      await reviewSuit("pm", ask);
      expect(confirmBatch).toHaveBeenCalledTimes(2);
      expect(entry("pm").items.permissions.via).toBe("local-batch");
    });

    it("a refused local batch keeps the lock unchanged when it holds a restriction, and drops only optional items otherwise", async () => {
      await reviewedLocal("rb", "", {});
      const before = lockBytes();
      writeSuit("rb", "version: 2\nname: rb\nmcp:\n  a: {command: node}\nhooks:\n  - {event: stop, command: jq .}\n");
      const no: ReviewSuitOptions = { ...quiet, interactive: true, confirmBatch: async () => false };
      await expect(reviewSuit("rb", no)).rejects.toThrow(RejectedRestrictionError);
      expect(lockBytes().equals(before)).toBe(true);
      writeSuit("rb", "version: 2\nname: rb\nmcp:\n  a: {command: node}\n");
      const out = await reviewSuit("rb", no);
      expect(out.inactive).toEqual([{ key: "mcp:a", reason: "not approved" }]);
      expect(entry("rb").items).toEqual({ "mcp:a": { hash: expect.any(String), restriction: false, approvedAt: expect.any(String), via: "refused" } });
    });
  });

  describe("floating packages and repairs (D2)", () => {
    const SERVERS = {
      npm: "mcp:\n  s:\n    command: npx\n    args: [-y, pkg]\n",
      pypi: "mcp:\n  s:\n    command: uvx\n    args: [pkg]\n",
    } as const;
    const resolverOf = (reg: FakeRegistry): IntegrityResolver => defaultResolver({ run: reg.run, fetch: reg.fetch, pathEnv: reg.pythonDir });
    const asking = (reg: FakeRegistry, seen: Pending[]): ReviewSuitOptions => ({
      ...quiet,
      resolver: resolverOf(reg),
      interactive: true,
      confirm: async (p) => {
        seen.push(p);
        return true;
      },
      confirmBatch: async (ps) => {
        seen.push(...ps);
        return true;
      },
    });
    const removeCopy = (suit: string): void => {
      const dir = path.join(depsDir(), entry(suit).deps.find((d) => d.owner === "mcp:s" && d.addedFor === undefined)!.artifact!.id);
      makeWritableRecursive(dir);
      fs.rmSync(dir, { recursive: true });
    };

    it("review passes the lock's previous deps into staging", async () => {
      const reg = fakeRegistry({ latest: { pkg: "3.2.0" } });
      const seen: Pending[] = [];
      const { outcome } = await reviewedLocal("pv", SERVERS.npm, {}, asking(reg, seen));
      expect(outcome.inactive).toEqual([]);
      expect(seen.map((p) => p.item.detail)).toEqual([
        expect.stringContaining("npm pkg 3.2.0 (newest release at least 5 days old; the manifest says 'npx -y pkg')"),
      ]);
      expect(reg.calls.filter((c) => c[0] === "npm")).toHaveLength(1);
      reg.latest.pkg = "3.4.0";
      reg.calls.length = 0;
      const again = await reviewSuit("pv", asking(reg, seen));
      expect(reg.calls).toEqual([]);
      expect(again.state).toBe("current");
      expect(seen).toHaveLength(1);
      expect(entry("pv").deps[0]).toMatchObject({ version: "3.2.0", floating: true });
    });

    it("--update moves a floating pin, and the moved pin is a changed item", async () => {
      const reg = fakeRegistry({ latest: { pkg: "3.2.0" } });
      await reviewedLocal("up", SERVERS.npm, {}, asking(reg, []));
      reg.latest.pkg = "3.4.0";
      const seen: Pending[] = [];
      const out = await reviewSuit("up", { ...asking(reg, seen), update: true });
      expect(out.state).toBe("updated");
      expect(seen.map((p) => p.state)).toEqual(["changed"]);
      expect(seen[0].item.detail).toContain("npm pkg 3.4.0 (newest release");
      expect(entry("up").deps[0]).toMatchObject({ version: "3.4.0", floating: true });
    });

    it("a failed --update keeps the server on its approved pin and warns", async () => {
      const reg = fakeRegistry({ latest: { pkg: "3.2.0" } });
      await reviewedLocal("uf", SERVERS.npm, {}, asking(reg, []));
      const before = entry("uf");
      const broken: IntegrityResolver = defaultResolver({ run: () => ({ status: 1, stdout: "", stderr: "" }), fetch: reg.fetch, pathEnv: reg.pythonDir });
      const seen: Pending[] = [];
      const out = await reviewSuit("uf", { ...asking(reg, seen), resolver: broken, update: true });
      expect(out.state).toBe("current");
      expect(out.inactive).toEqual([]);
      expect(out.warnings).toEqual(["--update couldn't resolve npm 'pkg'; keeping the reviewed pin 3.2.0"]);
      expect(seen).toEqual([]);
      expect(entry("uf")).toEqual(before);
    });

    it.each(["npm", "pypi"] as const)("%s repair at the same top-level version with a new transitive needs review (Review Focus 4)", async (kind) => {
      const reg = fakeRegistry({ latest: { pkg: "3.2.0" }, deps: { dep: "1.0.0" } });
      await reviewedLocal("rp", SERVERS[kind], {}, asking(reg, []));
      expect(entry("rp").deps[0].closure!.map((c) => `${c.name}@${c.version}`)).toEqual(["dep@1.0.0", "pkg@3.2.0"]);
      removeCopy("rp");
      reg.deps.dep = "1.0.1";
      const seen: Pending[] = [];
      const out = await reviewSuit("rp", asking(reg, seen));
      expect(seen.map((p) => [p.item.key, p.state])).toEqual([["mcp:s", "changed"]]);
      expect(seen[0].item.detail).toContain(CLOSURE_CHANGED);
      expect(seen[0].item.detail).toContain("+ dep@1.0.1");
      expect(seen[0].item.detail).toContain("- dep@1.0.0");
      expect(out.inactive).toEqual([]);
      expect(entry("rp").deps[0]).toMatchObject({ version: "3.2.0", closureChange: { added: ["dep@1.0.1"], removed: ["dep@1.0.0"] } });
      // Approved: the next review is current.
      expect((await reviewSuit("rp", asking(reg, seen))).state).toBe("current");
      expect(seen).toHaveLength(1);
    });

    it.each(["npm", "pypi"] as const)("%s: a repair with the same closure is silent", async (kind) => {
      const reg = fakeRegistry({ latest: { pkg: "3.2.0" }, deps: { dep: "1.0.0" } });
      await reviewedLocal("sl", SERVERS[kind], {}, asking(reg, []));
      const before = entry("sl");
      removeCopy("sl");
      reg.calls.length = 0;
      const seen: Pending[] = [];
      const out = await reviewSuit("sl", asking(reg, seen));
      expect(seen).toEqual([]);
      expect(out.state).toBe("current");
      expect(entry("sl")).toEqual(before);
      expect(reg.calls.some((c) => c[0] === "npm" || c[2] === "compile")).toBe(true);
    });

    it("npx -y pkg and uvx pkg servers are active after review", async () => {
      const { outcome } = await reviewedLocal("s", "mcp:\n  fs:\n    command: npx\n    args: [-y, pkg]\n  fetch:\n    command: uvx\n    args: [mcp-server-fetch]\n", {});
      expect(outcome.inactive).toEqual([]);
    });
  });
});

describe("refusals and content-only review (Task 7a)", () => {
  useTempHome();
  const never = async (): Promise<boolean> => {
    throw new Error("no prompt expected");
  };
  const silent: ReviewSuitOptions = { ...quiet, interactive: true, confirm: never, confirmBatch: never };

  it("an explicit no is pinned via refused; the unchanged server isn't asked again; a changed one asks", async () => {
    await reviewedLocal("rf", "", {});
    writeSuit("rf", "version: 2\nname: rf\nmcp:\n  x: {command: node}\n");
    const no = vi.fn(async () => false);
    const out = await reviewSuit("rf", { ...quiet, interactive: true, confirmBatch: no });
    expect(out.inactive).toEqual([{ key: "mcp:x", reason: "not approved" }]);
    expect(entry("rf").items["mcp:x"]).toMatchObject({ restriction: false, via: "refused" });
    const again = await reviewSuit("rf", silent);
    expect(again.state).toBe("current");
    expect(loadSnapshot(again.snapshot).body.manifest.mcp).toEqual({});
    expect((await reviewState("rf", readLockV2(), fakeResolver)).state).toBe("current");
    expect((await inspectSuit("rf", fakeResolver)).needsConfirm).toEqual([]);
    // A changed refused item asks again (M1 deferred Task 18).
    writeSuit("rf", "version: 2\nname: rf\nmcp:\n  x: {command: node, args: [v2]}\n");
    const yes = vi.fn(async (_ps: Pending[]) => true);
    await reviewSuit("rf", { ...quiet, interactive: true, confirmBatch: yes });
    expect(yes).toHaveBeenCalledTimes(1);
    expect(yes.mock.calls[0][0].map((p) => `${p.state} ${p.item.key}`)).toEqual(["changed mcp:x"]);
    expect(entry("rf").items["mcp:x"].via).toBe("local-batch");
    // A refused server that leaves the manifest is no removal to approve; the no is kept.
    writeSuit("rf", "version: 2\nname: rf\nmcp:\n  y: {command: node}\n");
    await reviewSuit("rf", { ...quiet, interactive: true, confirmBatch: no });
    expect(entry("rf").items["mcp:y"].via).toBe("refused");
    writeSuit("rf", "version: 2\nname: rf\n");
    const gone = await reviewSuit("rf", { ...silent, confirm: async () => true });
    expect(Object.keys(entry("rf").items)).toEqual(["mcp:y"]);
    expect(entry("rf").items["mcp:y"].via).toBe("refused");
    expect(gone.inactive).toEqual([]);
  });

  it("no input never records a refusal", async () => {
    await reviewedLocal("ni", "", {});
    writeSuit("ni", "version: 2\nname: ni\nmcp:\n  x: {command: node}\n");
    const out = await reviewSuit("ni", quiet);
    expect(out.inactive).toEqual([{ key: "mcp:x", reason: "not approved" }]);
    expect(entry("ni").items["mcp:x"]).toBeUndefined();
    const batch = vi.fn(async () => true);
    await reviewSuit("ni", { ...quiet, interactive: true, confirmBatch: batch });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(entry("ni").items["mcp:x"].via).toBe("local-batch");
  });

  it("a remote prompt answered no is pinned via refused too", async () => {
    writeSuit("rr", "version: 2\nname: rr\nmcp:\n  x: {command: node}\n");
    await reviewSuit("rr", { ...quiet, interactive: true, confirm: async () => false });
    expect(entry("rr").items["mcp:x"].via).toBe("refused");
    expect((await reviewSuit("rr", { ...quiet, interactive: true, confirm: never })).state).toBe("current");
  });

  it("contentOnly takes a skill edit and keeps the old definition of a changed server", async () => {
    const { roots } = await reviewedLocal("co", "skills: [s]\nmcp:\n  x: {command: node, args: [a]}\n", { s: "one" });
    const pin = entry("co").items["mcp:x"];
    const deps = entry("co").deps;
    writeSuit("co", "version: 2\nname: co\nskills: [s]\nmcp:\n  x: {command: node, args: [b]}\n");
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    const before = await inspectSuit("co", fakeResolver);
    expect(before.content.map((p) => p.item.key)).toEqual(["skills:s"]);
    expect(before.needsConfirm.map((p) => p.item.key)).toEqual(["mcp:x"]);
    const out = await reviewSuit("co", { ...silent, contentOnly: true });
    expect(out.state).toBe("updated");
    expect(out.inactive).toEqual([]);
    const snap = loadSnapshot(out.snapshot);
    expect(fs.readFileSync(path.join(snap.trees["skills:s"].root, "SKILL.md"), "utf8")).toBe("two");
    expect(snap.body.manifest.mcp.x).toMatchObject({ command: "node", args: ["a"] });
    expect(snap.body.deps).toEqual(deps);
    expect(entry("co").items["mcp:x"]).toEqual(pin);
    expect(entry("co").items["skills:s"].via).toBe("local-origin");
    const after = await inspectSuit("co", fakeResolver);
    expect(after.content).toEqual([]);
    expect(after.needsConfirm.map((p) => `${p.state} ${p.item.key}`)).toEqual(["changed mcp:x"]);
    expect((await reviewSuit("co", { ...silent, contentOnly: true })).state).toBe("current");
    expect(staged()).toEqual([]);
  });

  it("contentOnly keeps the approved server when the stage holds the live one (a literal secret)", async () => {
    const { roots } = await reviewedLocal("ch", "skills: [s]\nmcp:\n  x: {command: node, args: [a]}\n", { s: "one" });
    const pin = entry("ch").items["mcp:x"];
    writeSuit("ch", "version: 2\nname: ch\nskills: [s]\nmcp:\n  x: {command: node, args: [-H, 'Authorization: Bearer canary123']}\n");
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    const out = await reviewSuit("ch", { ...silent, contentOnly: true });
    expect(out.inactive).toEqual([]);
    const body = loadSnapshot(out.snapshot).body;
    expect(body.manifest.mcp.x).toMatchObject({ args: ["a"] });
    expect(body.deps.map((d) => d.owner)).toEqual(["mcp:x"]);
    expect(entry("ch").items["mcp:x"]).toEqual(pin);
    expect(JSON.stringify(body)).not.toContain("canary123");
  });

  it("contentOnly leaves a pending new server out, inactive", async () => {
    await reviewedLocal("cn", "skills: [s]\n", { s: "one" });
    // An unfetched package: contentOnly checks, it never prefetches.
    writeSuit("cn", "version: 2\nname: cn\nskills: [s]\nmcp:\n  x:\n    command: npx\n    args: [-y, pkg]\n");
    const out = await reviewSuit("cn", { ...silent, contentOnly: true });
    expect(out.inactive).toEqual([{ key: "mcp:x", reason: WAITING }]);
    expect(WAITING).toBe("waiting for your approval");
    expect(loadSnapshot(out.snapshot).body.manifest.mcp).toEqual({});
    expect(loadSnapshot(out.snapshot).body.deps).toEqual([]);
    expect(entry("cn").items["mcp:x"]).toBeUndefined();
    expect(fs.existsSync(depsDir()) ? fs.readdirSync(depsDir()) : []).toEqual([]);
    const batch = vi.fn(async (_ps: Pending[]) => true);
    const full = await reviewSuit("cn", { ...quiet, interactive: true, confirmBatch: batch });
    expect(batch.mock.calls[0][0].map((p) => `${p.state} ${p.item.key}`)).toEqual(["new mcp:x"]);
    expect(full.inactive).toEqual([]);
  });

  it("contentOnly carries a pending native hook's previous definition and a removed required hook (P17)", async () => {
    const { roots } = await reviewedLocal(
      "cx",
      "skills: [s]\nhooks:\n  - {event: stop, command: jq .}\nx-codex:\n  hooks: [{command: one}]\n",
      { s: "one" },
    );
    const pins = entry("cx").items;
    writeSuit("cx", "version: 2\nname: cx\nskills: [s]\nx-codex:\n  hooks: [{command: two}, {command: three}]\n");
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    const out = await reviewSuit("cx", { ...silent, contentOnly: true });
    const body = loadSnapshot(out.snapshot).body;
    expect(body.manifest.x.codex).toEqual({ hooks: [{ command: "one" }] });
    expect(body.manifest.hooks.map((h) => h.command)).toEqual(["jq ."]);
    expect(body.hookIds).toEqual([hookOccurrenceIds("cx", [hook("jq .")])[0]]);
    expect(body.deps.map((d) => d.owner)).toEqual([`hook:${body.hookIds[0]}`]);
    const now = entry("cx").items;
    for (const k of Object.keys(pins)) if (k !== "skills:s") expect(now[k]).toEqual(pins[k]);
    expect(now["xhook:codex:cx.1"]).toBeUndefined();
    const insp = await inspectSuit("cx", fakeResolver);
    expect(insp.needsConfirm.map((p) => `${p.state} ${p.item.key}`).sort()).toEqual(
      ["changed xhook:codex:cx.0", "new xhook:codex:cx.1", `removed hook:${body.hookIds[0]}`].sort(),
    );
  });

  it("contentOnly puts a removed hook back at its approved place, and records a waiting required hook as required", async () => {
    const { roots } = await reviewedLocal("ho", "skills: [s]\nhooks:\n  - {event: stop, command: jq a}\n  - {event: stop, command: jq b}\n", { s: "one" });
    const approved = loadSnapshot(entry("ho").snapshot!).body;
    writeSuit("ho", "version: 2\nname: ho\nskills: [s]\nhooks:\n  - {event: stop, command: jq b}\n  - {event: stop, command: jq c}\n");
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    const out = await reviewSuit("ho", { ...silent, contentOnly: true });
    const body = loadSnapshot(out.snapshot).body;
    expect(body.manifest.hooks.map((h) => h.command)).toEqual(["jq a", "jq b"]);
    expect(body.hookIds).toEqual(approved.hookIds);
    expect(body.inactive).toEqual([{ key: expect.stringMatching(/^hook:/), reason: WAITING, required: true }]);
    expect(entry("ho").items[body.inactive[0].key]).toBeUndefined();
  });

  it("contentOnly on a remote suit keeps the approved permissions while a widening waits", async () => {
    await reviewedUnknown("rp", "permissions: {shell: prompt}\nmcp:\n  gone: {command: node}\n");
    const pin = entry("rp").items.permissions;
    writeSuit("rp", "version: 2\nname: rp\npermissions: {shell: allow}\n");
    const insp = await inspectSuit("rp", fakeResolver);
    expect(insp.content.map((p) => `${p.state} ${p.item.key}`)).toEqual(["removed mcp:gone"]);
    expect(insp.needsConfirm.map((p) => `${p.state} ${p.item.key}`)).toEqual(["changed permissions"]);
    const out = await reviewSuit("rp", { ...silent, contentOnly: true });
    const body = loadSnapshot(out.snapshot).body;
    expect(body.manifest.permissions).toEqual(loadSnapshot(entry("rp").snapshot!).body.manifest.permissions);
    expect(body.manifest.permissions).toMatchObject({ shell: "prompt" });
    expect(body.manifest.mcp).toEqual({});
    expect(entry("rp").items).toEqual({ permissions: pin });
  });

  it("contentOnly keeps the approved model and leaves a new setting unset", async () => {
    const { roots } = await reviewedLocal("ms2", "skills: [s]\nmodel: fast\n", { s: "one" });
    writeSuit("ms2", "version: 2\nname: ms2\nskills: [s]\nmodel: balanced\ninherit: ambient\n");
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    const insp = await inspectSuit("ms2", fakeResolver);
    expect(insp.needsConfirm.map((p) => `${p.state} ${p.item.key}`).sort()).toEqual(["changed manifest", "new settings"]);
    const out = await reviewSuit("ms2", { ...silent, contentOnly: true });
    const m = loadSnapshot(out.snapshot).body.manifest;
    expect(m.model).toEqual({ tier: "fast" });
    expect(m.inherit).toBeUndefined();
    expect(entry("ms2").items.settings).toBeUndefined();
    expect(out.inactive).toEqual([]);
  });

  it("contentOnly on a suit of unknown origin keeps the approved copy of a changed skill", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "one" });
    writeLibraryFile("skills", "t", { "SKILL.md": "t" });
    await reviewedUnknown("cu", "skills: [s, t]\n");
    const pins = entry("cu").items;
    fs.writeFileSync(path.join(root, "SKILL.md"), "two");
    writeSuit("cu", "version: 2\nname: cu\nskills: [s]\n");
    const insp = await inspectSuit("cu", fakeResolver);
    expect(insp.content.map((p) => `${p.state} ${p.item.key}`)).toEqual(["removed skills:t"]);
    expect(insp.needsConfirm.map((p) => `${p.state} ${p.item.key}`)).toEqual(["changed skills:s"]);
    const out = await reviewSuit("cu", { ...silent, contentOnly: true });
    const snap = loadSnapshot(out.snapshot);
    expect(snap.body.manifest.skills).toEqual(["s"]);
    expect(fs.readFileSync(path.join(snap.trees["skills:s"].root, "SKILL.md"), "utf8")).toBe("one");
    expect(entry("cu").items).toEqual({ "skills:s": pins["skills:s"] });
    expect(staged()).toEqual([]);
  });

  it("a refused skill turns off only the server that runs a script in it; a required hook using it refuses the suit", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "s", "run.js": "// run\n" });
    const script = JSON.stringify(path.join(root, "run.js"));
    writeSuit("po", `version: 2\nname: po\nskills: [s]\nmcp:\n  x: {command: node, args: [${script}]}\n  y: {command: node}\n`);
    const answer = async (p: Pending): Promise<boolean> => p.item.key !== "skills:s";
    const out = await reviewSuit("po", { ...quiet, interactive: true, confirm: answer });
    expect(out.inactive).toEqual([
      { key: "skills:s", reason: "not approved" },
      { key: "mcp:x", reason: expect.stringContaining("is in skills:s, which the suit doesn't have") },
    ]);
    const body = loadSnapshot(out.snapshot).body;
    expect(Object.keys(body.manifest.mcp)).toEqual(["y"]);
    expect(body.deps.map((d) => d.owner)).toEqual(["mcp:y"]);
    expect(entry("po").items["mcp:x"].via).toBe("prompt");
    // Off because its tree is refused, and still: not drift, nothing to warn about at launch.
    expect(await reviewState("po", readLockV2(), fakeResolver)).toMatchObject({ state: "current", changed: [], added: [], removed: [] });
    const launched = await prepare({ spec: "po", adapter: makeFakeAdapter(), cwd: outsideDir(), args: [], resume: false, flags: {}, resolver: fakeResolver });
    if (!launched.ok) throw new Error(launched.details.join());
    expect(launched.warnings).toEqual([]);
    expect(Object.keys(launched.input.launch)).toEqual(["mcp:y"]);

    const before = lockBytes();
    writeSuit("pr", `version: 2\nname: pr\nskills: [s]\nhooks:\n  - {event: stop, command: node ${script}}\n`);
    const err = await reviewSuit("pr", { ...quiet, interactive: true, confirm: answer }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual([expect.stringMatching(/^hook:/)]);
    expect(lockBytes().equals(before)).toBe(true);
    expect(staged()).toEqual([]);
  });

  it("keys with newlines print escaped", () => {
    const list = [{ key: "mcp:a\nb", reason: "cwd 'x\ny' \u001b[2J" }];
    expect(inactiveLines(list)).toEqual(["mcp:a\\nb: cwd 'x\\ny' \\x1b[2J"]);
    const err = new RejectedRestrictionError(list);
    expect(err.keys).toEqual(["mcp:a\nb"]);
    expect(err.lines).toEqual(inactiveLines(list));
    expect(err.message.split("\n")).toEqual(["suit refused; the lock and the previous snapshot are unchanged:", `  ${inactiveLines(list)[0]}`]);
  });
});
