import { describe, expect, it } from "vitest";
import { CLAUDE_NATIVE_EVENTS } from "../../src/core/adapters/claude/events.js";
import { resolveLayers, type LayerLoader } from "../../src/core/layers.js";
import { readLockV2, recordLocalOrigin, type SuitLock } from "../../src/core/lock.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { CLAUDEMD_NEEDS_MIGRATE, groupV1Hooks, readNativeHooks } from "../../src/core/native-hooks.js";
import { DEP_COPY_REASON, prepare } from "../../src/core/prepare.js";
import { RejectedRestrictionError, reviewSuit } from "../../src/core/review/review-suit.js";
import { loadSnapshot } from "../../src/core/snapshot.js";
import fs from "node:fs";
import path from "node:path";
import { depsDir } from "../../src/core/home.js";
import {
  fakeResolver,
  inputFor,
  makeFakeAdapter,
  makeWritableRecursive,
  outsideDir,
  reviewedLocal,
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
    expect(() => groupV1Hooks([{ event: "Stop", command: "a", extra: 1 }], "f")).toThrow(ManifestError);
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
});
