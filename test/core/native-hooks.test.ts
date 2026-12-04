import { describe, expect, it } from "vitest";
import { CLAUDE_NATIVE_EVENTS } from "../../src/core/adapters/claude/events.js";
import { buildSuit, NativeHookBlockedError } from "../../src/core/build.js";
import { parseLayerSpec, resolveLayers, type LayerLoader } from "../../src/core/layers.js";
import { commitSuitLock, readLockV2, recordLocalOrigin, type SuitLock } from "../../src/core/lock.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { CLAUDEMD_NEEDS_MIGRATE, groupV1Hooks, readNativeHooks } from "../../src/core/native-hooks.js";
import { DEP_COPY_REASON, prepare } from "../../src/core/prepare.js";
import { RejectedRestrictionError, reviewSuit } from "../../src/core/review/review-suit.js";
import { loadSnapshot, publishSnapshot } from "../../src/core/snapshot.js";
import type { Snapshot } from "../../src/core/snapshot-types.js";
import { stageSuit } from "../../src/core/stage.js";
import fs from "node:fs";
import path from "node:path";
import { depsDir, lockFilePath, snapshotsDir } from "../../src/core/home.js";
import {
  fakeResolver,
  inputFor,
  makeFakeAdapter,
  makeWritableRecursive,
  outsideDir,
  reviewedLayers,
  reviewedLocal,
  snapshotLoader,
  useTempHome,
  v2,
  writeSuit,
} from "./helpers.js";

/** An `x-claude` block with one native command hook under `event`. */
const XH = (_layer: string, event: string, command = "jq ."): string =>
  `x-claude:\n  hooks:\n    ${event}:\n      - matcher: ''\n        hooks: [{type: command, command: ${JSON.stringify(command)}}]\n`;

const quiet = { interactive: true, confirm: async () => true, confirmBatch: async () => true, print: () => {}, resolver: fakeResolver };

function entry(name: string): SuitLock {
  const read = readLockV2();
  if (read.state !== "ok") throw new Error(`lock is ${read.state}`);
  return read.lock.suits[name];
}

/** Reviews a local suit whose body is `yaml`; the error it throws, or undefined. */
async function reviewError(name: string, yaml: string, opts: Parameters<typeof reviewSuit>[1] = {}): Promise<unknown> {
  writeSuit(name, `version: 2\nname: ${name}\n${yaml}`);
  recordLocalOrigin(name, "suit new");
  return reviewSuit(name, { ...quiet, ...opts }).then(
    () => undefined,
    (e: unknown) => e,
  );
}

describe("native hooks", () => {
  useTempHome();

  it("a v1 flat hook list becomes Claude settings groups", () => {
    expect(groupV1Hooks([{ event: "PreToolUse", matcher: "Bash", command: "echo hi", timeout: 5 }], "f")).toEqual({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi", timeout: 5 }] }],
    });
    // Order kept, one group per entry.
    expect(groupV1Hooks([{ event: "Stop", command: "a" }, { event: "Stop", command: "b" }], "f")).toEqual({
      Stop: [{ hooks: [{ type: "command", command: "a" }] }, { hooks: [{ type: "command", command: "b" }] }],
    });
  });

  it("a malformed v1 hook names its index", () => {
    expect(() => groupV1Hooks([{ event: "Stop", command: "a" }, { event: "Stop" }], "f")).toThrow(/components\.hooks\[1\]: 'command'/);
    expect(() => groupV1Hooks([{ event: "Stop" }], "f")).toThrow(ManifestError);
    // Other keys are ignored, as legacy validateHook did.
    expect(groupV1Hooks([{ event: "Stop", command: "a", extra: 1 }], "f")).toEqual({ Stop: [{ hooks: [{ type: "command", command: "a" }] }] });
    expect(() => groupV1Hooks({}, "f")).toThrow(/must be a list/);
  });

  it("ids are per layer and survive the merge", async () => {
    const input = await inputFor({ base: { yaml: XH("base", "Stop"), skills: {} }, top: { yaml: "extends: [base]\n" + XH("top", "PreToolUse"), skills: {} } }, "top");
    expect(Object.keys(input.launch).filter((k) => k.startsWith("xhook:")).sort()).toEqual(["xhook:claude:base.0:0", "xhook:claude:top.0:0"]);
    expect(input.suit.resolved.xHookIds).toEqual({ claude: ["top.0", "base.0"] });
  });

  it("the same event set identically by two layers keeps the first layer's id", () => {
    const block = { hooks: { Stop: [{ hooks: [{ type: "command", command: "jq ." }] }] } };
    const load: LayerLoader = (n) => ({ manifest: v2(n, { x: { claude: block } }), xHookIds: { claude: [`${n}.0`] } });
    expect(resolveLayers(["a", "b"], load).xHookIds).toEqual({ claude: ["a.0"] });
    const bad: LayerLoader = (n) => ({ manifest: v2(n, { x: { claude: block } }), xHookIds: { claude: [] } });
    expect(() => resolveLayers(["a"], bad)).toThrow(/xHookIds/);
  });

  it("an unknown native event is refused; a native event outside the portable six is accepted", async () => {
    expect(CLAUDE_NATIVE_EVENTS).toContain("PreCompact");
    const err = await reviewError("u", XH("u", "NoSuchEvent"));
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["xhook:claude:u.0"]);
    expect((err as Error).message).toContain("'NoSuchEvent' isn't a Claude hook event on 2.1.336");

    const { outcome } = await reviewedLocal("pc", XH("pc", "PreCompact"), {});
    expect(loadSnapshot(outcome.snapshot).body.xHookIds).toEqual({ claude: ["pc.0"] });
    const input = await inputFor({ pc2: { yaml: XH("pc2", "PreCompact"), skills: {} } }, "pc2");
    expect(input.launch["xhook:claude:pc2.0:0"]).toEqual({ command: "/usr/bin/jq .", args: [] });
  });

  it("a native hook's npx dependency is reviewed, prefetched and checked; a tampered copy blocks", async () => {
    const asked: string[] = [];
    await reviewedLocal("nh", XH("nh", "Stop", "npx foo@1.2.3 --flag"), {}, { confirmBatch: async (ps) => (asked.push(...ps.map((p) => p.item.detail)), true) });
    expect(asked.join("\n")).toMatch(/dependency npm foo@1\.2\.3[\s\S]*copy tree/);
    const dep = entry("nh").deps.find((d) => d.owner === "xhook:claude:nh.0:0");
    expect(dep).toMatchObject({ kind: "npm", status: "pinned" });
    expect(dep!.artifact).toBeDefined();

    const adapter = makeFakeAdapter({ caps: { interactive: { nativeHooks: true } } });
    const base = { spec: "nh", adapter, cwd: outsideDir(), args: [], resume: false, flags: {}, resolver: fakeResolver };
    const ok = await prepare(base);
    if (!ok.ok) throw new Error(JSON.stringify(ok));
    const cmd = ok.input.launch["xhook:claude:nh.0:0"].command;
    expect(cmd).toContain(depsDir());
    expect(cmd).toMatch(/ --flag$/);

    const dir = path.join(depsDir(), dep!.artifact!.id);
    makeWritableRecursive(dir);
    fs.appendFileSync(path.join(dir, dep!.artifact!.entry), "x");
    const r = await prepare({ ...base, adapter: makeFakeAdapter({ caps: { interactive: { nativeHooks: true } } }) });
    expect(r).toEqual({ ok: false, reason: "blocked", details: [`xhook:claude:nh.0:0: ${DEP_COPY_REASON}`] });
  });

  it("refusing one native hook refuses the suit", async () => {
    const yaml =
      "x-claude:\n  hooks:\n    Stop:\n      - hooks: [{type: command, command: 'jq a'}]\n      - hooks: [{type: command, command: 'jq b'}]\n";
    writeSuit("r", `version: 2\nname: r\n${yaml}`);
    const err = await reviewSuit("r", { ...quiet, confirm: async (p) => p.item.key !== "xhook:claude:r.0" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["xhook:claude:r.0"]);
  });

  it("a v1 suit with claudemd is refused with the migrate pointer", async () => {
    writeSuit("old", "name: old\ncomponents:\n  claudemd: [c]\n");
    await expect(reviewSuit("old", quiet)).rejects.toThrow(CLAUDEMD_NEEDS_MIGRATE);
  });

  it("a v1 suit's hooks launch as native hooks", async () => {
    writeSuit("v1h", "name: v1h\ncomponents:\n  hooks:\n    - {event: PreToolUse, matcher: Bash, command: jq ., timeout: 5}\n");
    recordLocalOrigin("v1h", "suit new");
    const out = await reviewSuit("v1h", quiet);
    expect(loadSnapshot(out.snapshot).body.manifest.x.claude).toEqual({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "jq .", timeout: 5 }] }] },
    });
    expect(Object.keys(entry("v1h").items)).toEqual(["xhook:claude:v1h.0"]);
  });

  it.each(["{type: http, url: 'https://x'}", "{type: wasm, module: m}", "{type: mcp_tool, server: s, tool: t}"])("refuses %s", async (h) => {
    const err = await reviewError("t", `x-claude:\n  hooks:\n    Stop:\n      - hooks: [${h}]\n`);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["xhook:claude:t.0"]);
    expect((err as Error).message).toMatch(/x-claude hook type '(http|wasm|mcp_tool)' isn't supported yet/);
  });

  it("prompt and agent hooks are reviewed as text and have no launch entry", async () => {
    const yaml = "x-claude:\n  hooks:\n    Stop:\n      - hooks: [{type: prompt, prompt: 'check it'}, {type: agent, prompt: 'verify'}]\n";
    const input = await inputFor({ pa: { yaml, skills: {} } }, "pa");
    expect(Object.keys(input.launch)).toEqual([]);
    const r = readNativeHooks("claude", input.suit.resolved.manifest.x.claude!.hooks, ["pa.0"]);
    expect(r).toEqual({ commands: [], opaque: ["xhook:claude:pa.0"], refused: [] });
  });

  it("another harness's native hooks are opaque and never launched", async () => {
    const input = await inputFor({ fx: { yaml: "x-codex:\n  hooks: [{command: one}]\n", skills: {} } }, "fx");
    expect(input.suit.resolved.xHookIds).toEqual({ codex: ["fx.0"] });
    expect(Object.keys(input.launch)).toEqual([]);
    expect(readNativeHooks("codex", [{ command: "one" }], ["fx.0"])).toEqual({ commands: [], opaque: ["xhook:codex:fx.0"], refused: [] });
  });

  it("contentOnly carries a pending native hook's previous definition with its dependency records", async () => {
    const { roots } = await reviewedLocal("cn", "skills: [s]\n" + XH("cn", "Stop", "npx foo@1.2.3"), { s: "one" });
    const before = loadSnapshot(entry("cn").snapshot!).body;
    const pin = entry("cn").items["xhook:claude:cn.0"];
    writeSuit("cn", "version: 2\nname: cn\nskills: [s]\n" + XH("cn", "Stop", "npx foo@2.0.0"));
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    const out = await reviewSuit("cn", { ...quiet, contentOnly: true });
    const body = loadSnapshot(out.snapshot).body;
    expect(body.manifest.x.claude).toEqual(before.manifest.x.claude);
    expect(body.xHookIds).toEqual({ claude: ["cn.0"] });
    expect(body.deps.filter((d) => d.owner === "xhook:claude:cn.0:0").map((d) => d.spec)).toEqual(["foo@1.2.3"]);
    expect(entry("cn").items["xhook:claude:cn.0"]).toEqual(pin);
  });
  it("build blocks a native hook the merged suit can't honour, naming it and why", async () => {
    const snaps = await reviewedLayers({ ob: { yaml: XH("ob", "Stop"), skills: {} } });
    // An old-shape block in a snapshot that loads: every element reads as refused.
    const old: Snapshot = { ...snaps.ob, body: { ...snaps.ob.body, manifest: { ...snaps.ob.body.manifest, x: { claude: { hooks: { Stop: [{ command: "npx foo" }] } } } } } };
    const all = { ob: old };
    const resolved = resolveLayers(parseLayerSpec("ob"), snapshotLoader(all));
    const err = (() => {
      try {
        buildSuit(resolved, all);
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(NativeHookBlockedError);
    expect((err as NativeHookBlockedError).lines).toEqual(["xhook:claude:ob.0: a hook group must be a mapping with a 'hooks' list"]);
  });

  it("a snapshot body without xHookIds blocks the build and launches nothing", async () => {
    const snaps = await reviewedLayers({ ni: { yaml: XH("ni", "Stop", "npx foo@1.2.3"), skills: {} } });
    const { xHookIds: _gone, ...rest } = snaps.ni.body;
    const all = { ni: { ...snaps.ni, body: rest as Snapshot["body"] } };
    const resolved = resolveLayers(parseLayerSpec("ni"), snapshotLoader(all));
    expect(() => buildSuit(resolved, all)).toThrow("review suit 'ni' again: its native hooks predate hook ids");
  });

  it("an id-less native block blocks prepare; contentOnly refuses it and changes nothing; a plain review fixes it", async () => {
    const two = (pre: string): string =>
      "skills: [s]\nx-claude:\n  hooks:\n" +
      `    PreToolUse:\n      - hooks: [{type: command, command: ${JSON.stringify(pre)}}]\n` +
      "    Stop:\n      - hooks: [{type: command, command: 'jq b'}]\n";
    const { roots } = await reviewedLocal("ol", two("jq a"), { s: "one" });
    const e = entry("ol");
    const snap = loadSnapshot(e.snapshot!);
    const st = await stageSuit("ol", { kind: "library" }, "local", fakeResolver);
    const ref = publishSnapshot(st, { ...snap.body, xHookIds: {} }, Object.keys(st.trees));
    commitSuitLock("ol", e.revision, { origin: e.origin, sourceManifestHash: e.sourceManifestHash, items: e.items, deps: e.deps, inactive: e.inactive, snapshot: ref });

    const run = () =>
      prepare({ spec: "ol", adapter: makeFakeAdapter({ caps: { interactive: { nativeHooks: true } } }), cwd: outsideDir(), args: [], resume: false, flags: {}, resolver: fakeResolver });
    expect(await run()).toEqual({ ok: false, reason: "blocked", details: ["review suit 'ol' again: its native hooks predate hook ids"] });

    // Change only PreToolUse (ol.0) and a skill: contentOnly refuses, writing nothing.
    writeSuit("ol", "version: 2\nname: ol\n" + two("jq -r a"));
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    const lockBefore = fs.readFileSync(lockFilePath());
    const snapsBefore = fs.readdirSync(path.join(snapshotsDir(), "ol")).sort();
    const err = await reviewSuit("ol", { ...quiet, contentOnly: true }).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(RejectedRestrictionError);
    expect((err as RejectedRestrictionError).keys).toEqual(["x:claude"]);
    expect((err as Error).message).toContain("review suit 'ol' again: its native hooks predate hook ids");
    expect(fs.readFileSync(lockFilePath()).equals(lockBefore)).toBe(true);
    expect(fs.readdirSync(path.join(snapshotsDir(), "ol")).sort()).toEqual(snapsBefore);

    // A plain review republishes with ids, and both native hooks launch.
    const out = await reviewSuit("ol", quiet);
    expect(loadSnapshot(out.snapshot).body.xHookIds).toEqual({ claude: ["ol.0", "ol.1"] });
    const ok = await run();
    if (!ok.ok) throw new Error(JSON.stringify(ok));
    expect(Object.keys(ok.input.launch).sort()).toEqual(["xhook:claude:ol.0:0", "xhook:claude:ol.1:0"]);
  });

  it("a deleted native hook dependency copy blocks", async () => {
    await reviewedLocal("dc", XH("dc", "Stop", "npx foo@1.2.3"), {});
    const dep = entry("dc").deps.find((d) => d.owner === "xhook:claude:dc.0:0")!;
    const dir = path.join(depsDir(), dep.artifact!.id);
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    const adapter = makeFakeAdapter({ caps: { interactive: { nativeHooks: true } } });
    const r = await prepare({ spec: "dc", adapter, cwd: outsideDir(), args: [], resume: false, flags: {}, resolver: fakeResolver });
    expect(r).toEqual({ ok: false, reason: "blocked", details: [`xhook:claude:dc.0:0: ${DEP_COPY_REASON}`] });
    expect(adapter.calls.compile).toBe(0);
  });

  it("a group mixing a prompt hook with an unsupported type is refused as a whole", () => {
    const hooks = { Stop: [{ hooks: [{ type: "prompt", prompt: "p" }, { type: "command", command: "jq ." }, { type: "http", url: "https://x" }] }] };
    expect(readNativeHooks("claude", hooks, ["m.0"])).toEqual({
      commands: [],
      opaque: [],
      refused: [{ item: "xhook:claude:m.0", reason: "x-claude hook type 'http' isn't supported yet" }],
    });
  });
});
