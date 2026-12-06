import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { LoadProfile } from "../../src/core/adapter.js";
import { makeCompileInput, type BuiltSuit, type CompileInput } from "../../src/core/build.js";
import { estimateCost, formatTokens } from "../../src/core/cost.js";
import { digestOf } from "../../src/core/hash.js";
import { libraryDir } from "../../src/core/home.js";
import { builtFrom, fakeCaps, useTempHome, writeLibraryFile } from "./helpers.js";

useTempHome();

const profile: LoadProfile = {
  skillDescCap: 250,
  skillListingBudget: 100_000,
  mcpSchemas: "upfront",
  eagerTools: [],
  rules: "full",
  agents: "description",
  commands: "description",
};

const none: LoadProfile = { ...profile, rules: "none", agents: "none", commands: "none" };

function inputOf(suit: BuiltSuit, skipped: CompileInput["skipped"] = []): CompileInput {
  return makeCompileInput({
    suit,
    harness: "claude",
    harnessBinary: "claude",
    harnessVersion: "1",
    adapterVersion: "1.0.0",
    entryPoint: "interactive",
    skipped,
    ambient: { items: [], hash: digestOf([]) },
    caps: fakeCaps(),
    validator: "native",
  });
}

const skillMd = (name: string, desc: string, body: string): string => `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

/** A reviewed one-layer suit with one skill. */
async function inputWithSkill(name: string, desc: string, body: string): Promise<CompileInput> {
  return inputOf(await builtFrom({ s: { yaml: `skills: [${name}]\n`, skills: { [name]: skillMd(name, desc, body) } } }, "s"));
}

/** A reviewed one-layer suit with one stdio MCP server running the host program `node`. */
async function inputWithMcp(server: string): Promise<CompileInput> {
  return inputOf(await builtFrom({ m: { yaml: `mcp:\n  ${server}: {command: node, args: ['--version']}\n`, skills: {} } }, "m"));
}

/** One rule (two .md files and a non-.md file), one agent and one command, plus skill `s`. */
async function builtWithOneOfEach(): Promise<BuiltSuit> {
  fs.mkdirSync(path.join(libraryDir(), "agents"), { recursive: true });
  writeLibraryFile("rules", "r", { "a.md": "x".repeat(40), "sub/b.md": "y".repeat(7), "notes.txt": "z".repeat(1000) });
  // The single-file form: library/agents/x.md.
  fs.writeFileSync(path.join(libraryDir(), "agents", "x.md"), "---\nname: x\ndescription: reviews code\n---\n" + "b".repeat(5000));
  writeLibraryFile("commands", "c", { "c.md": "---\ndescription: deploys it\n---\n" + "b".repeat(5000) });
  return builtFrom(
    { p: { yaml: "skills: [s]\nrules: [r]\nagents: [x]\ncommands: [c]\n", skills: { s: skillMd("s", "dd", "body") } } },
    "p",
  );
}

describe("estimateCost", () => {
  it("counts descriptions, never skill bodies (audit #4)", async () =>
    expect(estimateCost(await inputWithSkill("big", "d".repeat(120), "x".repeat(40_000)), profile).breakdown.skills).toBe(Math.ceil((3 + 120) / 4)));

  it("caps descriptions and the listing budget", async () => {
    const long = await inputWithSkill("big", "d".repeat(1000), "body");
    expect(estimateCost(long, profile).breakdown.skills).toBe(Math.ceil((3 + 250) / 4));

    const skills: Record<string, string> = {};
    for (let i = 0; i < 10; i++) skills[`sk${i}`] = skillMd(`sk${i}`, "d".repeat(200), "body");
    const ten = inputOf(await builtFrom({ t: { yaml: `skills: [${Object.keys(skills).join(", ")}]\n`, skills } }, "t"));
    // Uncapped, each is ceil((3 + 200) / 4) = 51, so ten are 510.
    expect(estimateCost(ten, { ...profile, skillListingBudget: 100_000 }).breakdown.skills).toBe(510);
    const capped = estimateCost(ten, { ...profile, skillListingBudget: 100 });
    expect(capped.breakdown.skills).toBe(100);
    expect(capped.tokens).toBe(100);
  });

  it("eager vs lazy with the same known schema differ", async () => {
    const input = await inputWithMcp("a");
    const schemas = { a: [{ tool: "t1", tokens: 300 }, { tool: "t2", tokens: 200 }] };
    expect(estimateCost(input, { ...profile, mcpSchemas: "upfront" }, schemas).breakdown.mcp).toBe(500);
    expect(estimateCost(input, { ...profile, mcpSchemas: "lazy", eagerTools: ["t2"] }, schemas).breakdown.mcp).toBe(200);
    expect(estimateCost(input, profile).partial).toBe(true);
  });

  it("unmeasured upfront MCP is partial and null; unmeasured lazy MCP is 0 and named", async () => {
    const input = await inputWithMcp("a");
    const upfront = estimateCost(input, profile);
    expect(upfront.breakdown.mcp).toBeNull();
    expect(upfront.notCounted).toContain("MCP tool schemas (not measured)");
    expect(upfront.label).toBe("~0 tok partial · estimate: skills, rules, agents, commands; not counted: MCP tool schemas (not measured)");

    const lazy = estimateCost(input, { ...profile, mcpSchemas: "lazy" });
    expect(lazy.breakdown.mcp).toBe(0);
    expect(lazy.partial).toBe(false);
    expect(lazy.notCounted).toEqual(["MCP tool schemas (loaded lazily)"]);
  });

  it("rules, agents and commands count under their profile and not under none", async () => {
    const input = inputOf(await builtWithOneOfEach());
    const full = estimateCost(input, profile);
    // Rules: the .md files only, ceil(bytes / 4): ceil(47 / 4).
    expect(full.breakdown.rules).toBe(Math.ceil((40 + 7) / 4));
    // Agents and commands: name + description from frontmatter, never the body.
    expect(full.breakdown.agents).toBe(Math.ceil((1 + "reviews code".length) / 4));
    expect(full.breakdown.commands).toBe(Math.ceil((1 + "deploys it".length) / 4));
    expect(full.breakdown.skills).toBe(Math.ceil((1 + 2) / 4));
    expect(full.breakdown.mcp).toBe(0);
    expect(full.tokens).toBe(full.breakdown.skills + full.breakdown.rules + full.breakdown.agents + full.breakdown.commands);
    expect(full.partial).toBe(false);
    expect(full.notCounted).toEqual([]);
    expect(full.label).toBe(`${formatTokens(full.tokens)} · estimate: skills, rules, agents, commands, MCP`);
    expect(full.label).not.toMatch(/exact/i);

    const off = estimateCost(input, none);
    expect(off.breakdown).toEqual({ skills: full.breakdown.skills, rules: 0, agents: 0, commands: 0, mcp: 0 });
    expect(off.label).toBe(`${formatTokens(off.tokens)} · estimate: skills, MCP`);
  });

  it("caps rules by rulesBudget", async () => {
    const input = inputOf(await builtWithOneOfEach());
    expect(estimateCost(input, { ...profile, rulesBudget: 5 }).breakdown.rules).toBe(5);
  });

  it("finds an agent's description in <dir>/<name>.md, else <dir>/AGENT.md; otherwise it is not counted", async () => {
    writeLibraryFile("agents", "named", { "named.md": "---\ndescription: aaaa\n---\n", "AGENT.md": "---\ndescription: wrong one\n---\n" });
    writeLibraryFile("agents", "plain", { "AGENT.md": "---\ndescription: bbbbbbbb\n---\n" });
    writeLibraryFile("agents", "lost", { "other.md": "---\ndescription: cc\n---\n" });
    writeLibraryFile("commands", "cmd", { "COMMAND.md": "---\ndescription: dddd\n---\n" });
    const input = inputOf(await builtFrom({ a: { yaml: "agents: [named, plain, lost]\ncommands: [cmd]\n", skills: {} } }, "a"));
    const est = estimateCost(input, profile);
    expect(est.breakdown.agents).toBe(Math.ceil((5 + 4) / 4) + Math.ceil((5 + 8) / 4));
    expect(est.breakdown.commands).toBe(Math.ceil((3 + 4) / 4));
    expect(est.notCounted).toEqual(["agents:lost (no description file)"]);
    expect(est.partial).toBe(true);
    expect(est.label).toMatch(/ partial · estimate: .*; not counted: agents:lost \(no description file\)$/);
  });

  it("a skipped item is not counted", async () => {
    const built = await builtWithOneOfEach();
    const all = estimateCost(inputOf(built), profile);
    expect(all.breakdown.agents).toBeGreaterThan(0);
    const est = estimateCost(inputOf(built, [{ key: "agents:x", reason: "unsupported" }]), profile);
    expect(est.breakdown.agents).toBe(0);
    expect(est.tokens).toBe(all.tokens - all.breakdown.agents);
  });

  it("skipped and inactive MCP servers and components are not counted", async () => {
    const input = await inputWithMcp("a");
    const schemas = { a: [{ tool: "t1", tokens: 300 }] };
    const skipped = { ...input, skipped: [{ key: "mcp:a", reason: "unsupported" }] };
    const est = estimateCost(skipped, profile, schemas);
    expect(est.breakdown.mcp).toBe(0);
    expect(est.partial).toBe(false);

    const built = await builtWithOneOfEach();
    const inactive = inputOf({ ...built, inactive: [{ key: "rules:r", reason: "held" }] });
    expect(estimateCost(inactive, profile).breakdown.rules).toBe(0);
  });
});

describe("estimateCost, fix round 1", () => {
  async function inputWithTwoServers(): Promise<CompileInput> {
    const yaml = "mcp:\n  a: {command: node, args: ['--version']}\n  b: {command: node, args: ['--help']}\n";
    return inputOf(await builtFrom({ m2: { yaml, skills: {} } }, "m2"));
  }

  it("one measured and one unmeasured server: the measured cost stays, the other is named", async () => {
    const input = await inputWithTwoServers();
    const schemas = { a: [{ tool: "t1", tokens: 5000 }, { tool: "t2", tokens: 200 }] };
    const up = estimateCost(input, profile, schemas);
    expect(up.breakdown.mcp).toBe(5200);
    expect(up.tokens).toBe(5200);
    expect(up.partial).toBe(true);
    expect(up.notCounted).toEqual(["mcp:b tool schemas (not measured)"]);
    expect(up.label).toBe("~5.2k tok partial · estimate: skills, rules, agents, commands, MCP; not counted: mcp:b tool schemas (not measured)");

    const lazy = estimateCost(input, { ...profile, mcpSchemas: "lazy", eagerTools: ["t2"] }, schemas);
    expect(lazy.breakdown.mcp).toBe(200);
    expect(lazy.partial).toBe(false);
    expect(lazy.notCounted).toEqual(["mcp:b tool schemas (loaded lazily)"]);
  });

  it("eagerTools accepts server:tool (that server only) and a bare tool (any server)", async () => {
    const input = await inputWithTwoServers();
    const schemas = { a: [{ tool: "t", tokens: 300 }], b: [{ tool: "t", tokens: 40 }, { tool: "u", tokens: 7 }] };
    const lazy = (eagerTools: string[]): number | null => estimateCost(input, { ...profile, mcpSchemas: "lazy", eagerTools }, schemas).breakdown.mcp;
    expect(lazy(["b:t"])).toBe(40);
    expect(lazy(["t"])).toBe(340);
    expect(lazy(["a:u", "b:u"])).toBe(7);
  });

  it("an inactive MCP server is not counted", async () => {
    const input = await inputWithMcp("a");
    const est = estimateCost({ ...input, suit: { ...input.suit, inactive: [{ key: "mcp:a", reason: "held" }] } }, profile);
    expect(est.breakdown.mcp).toBe(0);
    expect(est.partial).toBe(false);
    expect(est.notCounted).toEqual([]);
  });

  it("the listing name is the frontmatter name when it is a non-empty string, else the component name", async () => {
    writeLibraryFile("agents", "ag", { "ag.md": "---\nname: a-much-longer-name\ndescription: dd\n---\n" });
    writeLibraryFile("commands", "cm", { "cm.md": "---\nname: ''\ndescription: dd\n---\n" });
    const yaml = "skills: [sk]\nagents: [ag]\ncommands: [cm]\n";
    const input = inputOf(await builtFrom({ n: { yaml, skills: { sk: skillMd("skill-display-name", "dd", "") } } }, "n"));
    const est = estimateCost(input, profile);
    expect(est.breakdown.skills).toBe(Math.ceil(("skill-display-name".length + 2) / 4));
    expect(est.breakdown.agents).toBe(Math.ceil(("a-much-longer-name".length + 2) / 4));
    expect(est.breakdown.commands).toBe(Math.ceil((2 + 2) / 4));
  });

  it("a skill with no SKILL.md in its tree is not counted and makes the estimate partial", async () => {
    const input = await inputWithSkill("sk", "dd", "body");
    const empty = fs.mkdtempSync(path.join(libraryDir(), "empty-"));
    const t = input.suit.trees["skills:sk"];
    const est = estimateCost({ ...input, suit: { ...input.suit, trees: { "skills:sk": { ...t, root: empty } } } }, profile);
    expect(est.breakdown.skills).toBe(0);
    expect(est.partial).toBe(true);
    expect(est.notCounted).toEqual(["skills:sk (no description file)"]);
  });
});

describe("formatTokens", () => {
  it("formats tokens", () => expect([950, 1800, 12000].map(formatTokens)).toEqual(["~950 tok", "~1.8k tok", "~12k tok"]));
  it("rounds to one decimal under 10k and whole thousands above", () =>
    expect([0, 999, 1000, 1050, 9949, 9950, 10_400].map(formatTokens)).toEqual([
      "~0 tok",
      "~999 tok",
      "~1k tok",
      "~1.1k tok",
      "~9.9k tok",
      "~10k tok",
      "~10k tok",
    ]));
  it("rounds below 1000 to an integer and clamps negatives to 0", () =>
    expect([12.4, 999.4, 999.6, -5].map(formatTokens)).toEqual(["~12 tok", "~999 tok", "~1k tok", "~0 tok"]));
});
