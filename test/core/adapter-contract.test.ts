import { describe, expect, it } from "vitest";
import { assessFromCaps, hideableNow, type AmbientInventory, type AmbientItem } from "../../src/core/adapter.js";
import { digestOf } from "../../src/core/hash.js";
import { classifySupport } from "../../src/core/support.js";
import { builtFrom, fakeCaps, inputFor, makeFakeAdapter, useTempHome, writeLibraryFile } from "./helpers.js";

const home = useTempHome();

const inv = (items: AmbientItem[]): AmbientInventory => ({ items, hash: digestOf(items) });
const item = (surface: AmbientItem["surface"], name: string, extra: Partial<AmbientItem> = {}): AmbientItem => ({
  surface,
  name,
  source: "~/.claude/settings.json",
  executable: false,
  hideable: false,
  builtin: false,
  ...extra,
});

describe("hideableNow", () => {
  it("needs a hideable item, and the mechanism it names to be working", () => {
    expect(hideableNow(item("skills", "a"), fakeCaps())).toBe(false);
    expect(hideableNow(item("skills", "a", { hideable: true }), fakeCaps({ hide: { skillOverrides: false } }))).toBe(true);
    const bySkill = item("skills", "a", { hideable: true, hideBy: "skillOverrides" });
    expect(hideableNow(bySkill, fakeCaps())).toBe(true);
    expect(hideableNow(bySkill, fakeCaps({ hide: { skillOverrides: false } }))).toBe(false);
    const byPlugin = item("skills", "p:a", { hideable: true, hideBy: "enabledPlugins:p@market" });
    expect(hideableNow(byPlugin, fakeCaps({ hide: { skillOverrides: false } }))).toBe(true);
    expect(hideableNow(byPlugin, fakeCaps({ hide: { enabledPlugins: false } }))).toBe(false);
    // A mechanism the table doesn't know fails closed: listed, not hidden.
    expect(hideableNow(item("mcp", "m", { hideable: true, hideBy: "nope" as "strictMcp" }), fakeCaps())).toBe(false);
  });
});

describe("assessFromCaps: own config (D8)", () => {
  it("an unhideable ambient hook is listed, never a loss (D8)", async () => {
    const a = assessFromCaps(
      await builtFrom({ e: { yaml: "", skills: {} } }, "e"),
      fakeCaps(),
      inv([{ surface: "hooks", name: "npx-guard", source: "~/.claude/settings.json", executable: true, hideable: false, builtin: false }]),
      "claude",
    );
    expect(a.losses).toEqual([]);
    expect(a.ownConfig.map((i) => i.name)).toEqual(["npx-guard"]);
  });

  it("a hideable item is hidden by compile and counts nowhere; others are listed, and additive on a non-exclusive surface", async () => {
    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const hidden = item("skills", "hidden", { hideable: true, hideBy: "skillOverrides" });
    const stays = item("skills", "stays", { executable: true });
    const tool = item("mcp", "tool", { executable: true });
    const caps = fakeCaps({ surfaces: { skills: { supported: true, visibility: "additive", swap: "live" } } });
    const a = assessFromCaps(built, caps, inv([hidden, stays, tool]), "claude");
    expect(a).toEqual({ losses: [], skipped: [], additive: [stays], builtin: [], ownConfig: [stays, tool] });
  });

  it("listed items stay listed under --strict", async () => {
    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const a = assessFromCaps(built, fakeCaps(), inv([item("hooks", "npx-guard", { executable: true }), item("hooks", "fmt"), item("mcp", "gh")]), "claude");
    const r = classifySupport(a, built, "claude", { strict: true });
    expect(r.blocked).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.listed).toEqual([
      { code: "own-config", message: "also active from your claude config: MCP servers: 'gh'" },
      { code: "own-config", message: "also active from your claude config: hooks: 'npx-guard', 'fmt'" },
    ]);
    expect(classifySupport(a, built, "claude", {})).toEqual(r);
  });

  it("a hiding mechanism that stopped working lists its items and makes the surface additive (Review Focus 1)", async () => {
    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const servers = [item("mcp", "gh", { hideable: true, hideBy: "strictMcp" }), item("mcp", "db", { hideable: true, hideBy: "strictMcp" })];
    const skill = item("skills", "s", { hideable: true, hideBy: "skillOverrides" });
    const working = assessFromCaps(built, fakeCaps(), inv([...servers, skill]), "claude");
    expect(working).toMatchObject({ ownConfig: [], additive: [] });

    const dropped = assessFromCaps(built, fakeCaps({ hide: { strictMcp: false } }), inv([...servers, skill]), "claude");
    expect(dropped.losses).toEqual([]);
    expect(dropped.ownConfig).toEqual(servers);
    expect(dropped.additive).toEqual(servers);
    const r = classifySupport(dropped, built, "claude", { strict: true });
    expect(r.blocked).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.listed).toEqual([{ code: "own-config", message: "also active from your claude config: MCP servers: 'gh', 'db'" }]);
  });

  it("an additive item the adapter didn't list still warns, and blocks under --strict", async () => {
    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const other = item("skills", "other");
    const own = item("skills", "own");
    const a = { losses: [], skipped: [], builtin: [], additive: [own, other], ownConfig: [own] };
    expect(classifySupport(a, built, "agy", {}).warnings).toEqual([
      { code: "surface-additive", message: "ambient skills stay visible on agy (additive): 'other'" },
    ]);
    expect(classifySupport(a, built, "agy", { strict: true }).blocked.map((f) => f.code)).toEqual(["surface-additive"]);
  });

  it("own config is matched by content: equal copies in additive and ownConfig give no additive warning", async () => {
    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const own = item("skills", "own");
    const a = { losses: [], skipped: [], builtin: [], additive: [{ ...own }], ownConfig: [{ ...own }] };
    const r = classifySupport(a, built, "agy", { strict: true });
    expect(r.blocked).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.listed).toEqual([{ code: "own-config", message: "also active from your agy config: skills: 'own'" }]);
  });

  it("a suit with rules on a harness without rules gets only the blocking loss, not a skip", async () => {
    writeLibraryFile("rules", "style", { "style.md": "be brief\n" });
    const built = await builtFrom({ e: { yaml: "rules: [style]\n", skills: {} } }, "e");
    const a = assessFromCaps(built, fakeCaps({ rulesMode: "unsupported" }), inv([]), "claude");
    expect(a.losses).toEqual([
      { code: "rules-replace", message: "claude has no rules to append to; suit rules and the notice must append (spec §3.1)", waivable: false },
    ]);
    expect(a.skipped).toEqual([]);
    const r = classifySupport(a, built, "claude", {});
    expect(r.blocked.map((f) => f.code)).toEqual(["rules-replace"]);
    expect(r.warnings).toEqual([]);
    expect(r.lossDigest).toBeNull();
  });

  it("rules that can't append are one non-waivable loss for every suit, even an empty one", async () => {
    const empty = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    for (const rulesMode of ["replace", "unsupported"] as const) {
      const a = assessFromCaps(empty, fakeCaps({ rulesMode }), inv([]), "claude");
      expect(a.losses).toEqual([expect.objectContaining({ code: "rules-replace", waivable: false })]);
      expect(a.skipped).toEqual([]);
    }
    expect(assessFromCaps(empty, fakeCaps(), inv([]), "claude").losses).toEqual([]);
  });

  it("native hooks are a loss only when the harness can't run them", async () => {
    const yaml = "x-claude:\n  hooks:\n    Stop:\n      - matcher: ''\n        hooks: [{type: command, command: 'jq .'}]\n";
    const built = await builtFrom({ e: { yaml, skills: {} } }, "e");
    expect(assessFromCaps(built, fakeCaps(), inv([]), "claude").losses).toEqual([expect.objectContaining({ code: "hook-unsupported", waivable: false })]);
    expect(assessFromCaps(built, fakeCaps({ nativeHooks: true }), inv([]), "claude").losses).toEqual([]);
  });
});

describe("fake adapter launch contract", () => {
  it("parses args into kept by default, and builds an invocation that runs node with them", async () => {
    const a = makeFakeAdapter({ script: "process.exit(3)" });
    const parsed = a.parseArgs(["--x", "y"]);
    expect(parsed).toEqual({ refused: [], kept: ["--x", "y"], headless: false });
    const input = await inputFor({ e: { yaml: "", skills: {} } }, "e");
    const compiled = { key: "k", artifactDir: home(), reused: false, args: [], env: {}, notes: [] };
    const ctx = { sessionId: "s", sessionHome: home(), cwd: home(), nativeId: "n", resume: false };
    expect(a.invocation(compiled, input, ctx, parsed)).toEqual({ bin: process.execPath, args: ["-e", "process.exit(3)", "--x", "y"], env: {}, cwd: home() });
    const refusing = makeFakeAdapter({ parsed: { refused: [{ arg: "--bare", message: "no" }], kept: [], headless: false } });
    expect(refusing.parseArgs(["--bare"]).refused).toEqual([{ arg: "--bare", message: "no" }]);
  });

  it("inputFor defaults the binary to claude and caps to fakeCaps()", async () => {
    const input = await inputFor({ e: { yaml: "", skills: {} } }, "e");
    expect(input).toMatchObject({ harness: "claude", harnessBinary: "claude", caps: fakeCaps() });
    expect("launchArgs" in input).toBe(false);
  });
});
