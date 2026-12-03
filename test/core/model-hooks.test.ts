import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/core/hash.js";
import {
  formatHookV2,
  hookOccurrenceIds,
  parseHooks,
  PORTABLE_HOOK_EVENTS,
} from "../../src/core/manifest/hooks.js";
import { parseModel, resolveModel } from "../../src/core/manifest/model.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { hook } from "./helpers.js";

const claude = { tiers: { fast: "haiku" }, ownsModel: (m: string) => m.startsWith("claude-") };

describe("parseModel", () => {
  it("a tier name gives a tier, another string a single model, a harness map perHarness", () => {
    expect(parseModel("fast", "f")).toEqual({ tier: "fast" });
    expect(parseModel("reasoning", "f")).toEqual({ tier: "reasoning" });
    expect(parseModel("claude-opus-9", "f")).toEqual({ single: "claude-opus-9" });
    expect(parseModel({ claude: "opus", codex: "gpt-6" }, "f")).toEqual({
      perHarness: { claude: "opus", codex: "gpt-6" },
    });
  });

  it("rejects unknown harness keys, empty strings and other shapes", () => {
    expect(() => parseModel({ vim: "x" }, "f")).toThrow(/unknown harness 'vim'/);
    expect(() => parseModel({ claude: "" }, "f")).toThrow(ManifestError);
    expect(() => parseModel({ claude: 3 }, "f")).toThrow(/model.claude/);
    expect(() => parseModel({}, "f")).toThrow(/at least one harness/);
    expect(() => parseModel("", "f")).toThrow(ManifestError);
    expect(() => parseModel("  ", "f")).toThrow(ManifestError);
    expect(() => parseModel(5, "f")).toThrow(ManifestError);
    expect(() => parseModel(null, "f")).toThrow(ManifestError);
    expect(() => parseModel(["fast"], "f")).toThrow(ManifestError);
    try {
      parseModel({ vim: "x" }, "suit.yaml");
      expect.unreachable();
    } catch (e) {
      expect((e as ManifestError).field).toBe("model.vim");
      expect((e as ManifestError).message).toContain("suit.yaml");
    }
  });

  it("is wired into parseManifestV2", () => {
    expect(parseManifestV2({ version: 2, name: "s", model: "balanced" }, "f").model).toEqual({ tier: "balanced" });
    expect(() => parseManifestV2({ version: 2, name: "s", model: { nope: "x" } }, "f")).toThrow(/unknown harness/);
  });
});

describe("resolveModel", () => {
  it("tier mapping; unmapped tier warns and errors with strict", () => {
    expect(resolveModel({ tier: "fast" }, "claude", claude, {}).model).toBe("haiku");
    expect(resolveModel({ tier: "reasoning" }, "claude", claude, {}).warnings[0]).toMatch(/no mapping on claude/);
    expect(() => resolveModel({ tier: "reasoning" }, "claude", claude, { strict: true })).toThrow(ManifestError);
  });

  it("foreign single model skips; strict errors", () => {
    expect(resolveModel({ single: "gpt-6" }, "claude", claude, {}).warnings[0]).toMatch(/skipped/);
    expect(() => resolveModel({ single: "gpt-6" }, "claude", claude, { strict: true })).toThrow(ManifestError);
  });

  it("own single model passes through without warnings", () =>
    expect(resolveModel({ single: "claude-opus-9" }, "claude", claude, { strict: true })).toEqual({
      model: "claude-opus-9",
      warnings: [],
    }));

  it("perHarness picks this harness's entry; a missing entry gives no model and no warning", () => {
    expect(resolveModel({ perHarness: { claude: "opus" } }, "claude", claude, {})).toEqual({
      model: "opus",
      warnings: [],
    });
    const r = resolveModel({ perHarness: { codex: "gpt-6" } }, "claude", claude, { strict: true });
    expect(r).toEqual({ warnings: [] });
    expect("model" in r).toBe(false);
  });

  it("no spec gives no model and no warning", () =>
    expect(resolveModel(undefined, "claude", claude, { strict: true })).toEqual({ warnings: [] }));
});

describe("parseHooks", () => {
  it("hooks: portable events only; conflicting flags rejected", () => {
    expect(() => parseHooks([{ event: "PreToolUse", command: "x" }], "f")).toThrow(/x-<harness>.hooks/);
    expect(() => parseHooks([{ event: "stop", command: "x", required: true, optional: true }], "f")).toThrow(
      /required/,
    );
    expect(() => parseHooks([{ event: "stop", command: "x", required: false, optional: false }], "f")).toThrow(
      /required/,
    );
  });

  it("normalizes: optional always present (default required), absent matcher/timeout omitted", () => {
    const [h] = parseHooks([{ event: "stop", command: "say done" }], "f");
    expect(h).toEqual({ event: "stop", command: "say done", optional: false });
    expect("matcher" in h).toBe(false);
    expect("timeout" in h).toBe(false);
    expect(() => canonicalJson(h)).not.toThrow();
    const full = parseHooks(
      [
        { event: "pre_tool_use", matcher: "Bash", command: "check", timeout: 30, optional: true },
        { event: "session_start", command: "s", required: false },
        { event: "session_end", command: "e", required: true },
      ],
      "f",
    );
    expect(full).toEqual([
      { event: "pre_tool_use", matcher: "Bash", command: "check", timeout: 30, optional: true },
      { event: "session_start", command: "s", optional: true },
      { event: "session_end", command: "e", optional: false },
    ]);
  });

  it("accepts every portable event", () => {
    const hooks = parseHooks(
      PORTABLE_HOOK_EVENTS.map((event) => ({ event, command: "c" })),
      "f",
    );
    expect(hooks.map((h) => h.event)).toEqual([...PORTABLE_HOOK_EVENTS]);
  });

  it("rejects bad shapes with field paths", () => {
    expect(() => parseHooks({}, "f")).toThrow(/hooks must be a list/);
    expect(() => parseHooks(["x"], "f")).toThrow(/hooks\[0\] must be a mapping/);
    expect(() => parseHooks([{ command: "x" }], "f")).toThrow(/event/);
    expect(() => parseHooks([{ event: "stop" }], "f")).toThrow(/command/);
    expect(() => parseHooks([{ event: "stop", command: " " }], "f")).toThrow(/command/);
    expect(() => parseHooks([{ event: "stop", command: "x", matcher: "" }], "f")).toThrow(/matcher/);
    expect(() => parseHooks([{ event: "stop", command: "x", timeout: 0 }], "f")).toThrow(/timeout/);
    expect(() => parseHooks([{ event: "stop", command: "x", timeout: "5" }], "f")).toThrow(/timeout/);
    expect(() => parseHooks([{ event: "stop", command: "x", optional: "yes" }], "f")).toThrow(/optional/);
    expect(() => parseHooks([{ event: "stop", command: "x", type: "command" }], "f")).toThrow(/unknown field 'type'/);
    try {
      parseHooks([hook("a"), { event: "stop", command: "x", timeout: -1 }], "suit.yaml");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ManifestError);
      expect((e as ManifestError).field).toBe("hooks[1].timeout");
    }
  });

  it("is wired into parseManifestV2; null hooks mean none", () => {
    expect(parseManifestV2({ version: 2, name: "s", hooks: [{ event: "stop", command: "x" }] }, "f").hooks).toEqual([
      hook("x"),
    ]);
    expect(parseManifestV2({ version: 2, name: "s", hooks: null }, "f").hooks).toEqual([]);
    expect(() => parseManifestV2({ version: 2, name: "s", hooks: [{ event: "Stop", command: "x" }] }, "f")).toThrow(
      /x-<harness>.hooks/,
    );
  });
});

describe("hookOccurrenceIds", () => {
  it("identical hooks in one layer get distinct, stable ids", () => {
    const ids = hookOccurrenceIds("base", [hook("a"), hook("a"), hook("b")]);
    expect(new Set(ids).size).toBe(3);
    expect(hookOccurrenceIds("base", [hook("a"), hook("a"), hook("b")])).toEqual(ids);
    expect(hookOccurrenceIds("other", [hook("a")])[0]).not.toBe(ids[0]);
  });

  it("ids are 16 hex chars and depend on the hook, not its position among different hooks", () => {
    const [a, b] = hookOccurrenceIds("base", [hook("a"), hook("b")]);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(hookOccurrenceIds("base", [hook("b"), hook("a")])).toEqual([b, a]);
    expect(hookOccurrenceIds("base", [hook("a", { optional: true })])[0]).not.toBe(a);
  });

  it("ignores undefined-valued fields instead of throwing", () => {
    const loose = { ...hook("a"), matcher: undefined, timeout: undefined };
    expect(hookOccurrenceIds("base", [loose])).toEqual(hookOccurrenceIds("base", [hook("a")]));
  });
});

describe("formatHookV2", () => {
  it("formats long commands in full", () => expect(formatHookV2(hook("x".repeat(500)))).toContain("x".repeat(500)));

  it("shows event, matcher, timeout and required/optional", () => {
    expect(formatHookV2(hook("lint", { event: "pre_tool_use", matcher: "Bash", timeout: 10 }))).toBe(
      "pre_tool_use [Bash] timeout 10s required: lint",
    );
    expect(formatHookV2(hook("bye", { optional: true }))).toBe("stop optional: bye");
  });
});
