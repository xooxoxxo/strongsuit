import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { assessFromCaps, type AmbientInventory, type AmbientItem } from "../../src/core/adapter.js";
import { ARTIFACT_VAR, buildSuit, makeCompileInput, type BuiltSuit, type CompileInput } from "../../src/core/build.js";
import { canonicalJson, digestOf } from "../../src/core/hash.js";
import { depsDir, libraryDir } from "../../src/core/home.js";
import { resolveLayers } from "../../src/core/layers.js";
import { reviewSuit } from "../../src/core/review/review-suit.js";
import { loadSnapshot, type Snapshot } from "../../src/core/snapshot.js";
import {
  builtFrom,
  fakeCaps,
  fakeResolver,
  makeFakeAdapter,
  reviewedLayers,
  snapshotLoader,
  useTempHome,
  writeLibraryFile,
} from "./helpers.js";

const q = (s: string): string => JSON.stringify(s);

function inputFor(suit: BuiltSuit, over: Partial<Omit<CompileInput, "hash" | "launch">> = {}): CompileInput {
  return makeCompileInput({
    suit,
    harness: "claude",
    harnessVersion: "1",
    adapterVersion: "1",
    entryPoint: "interactive",
    skipped: [],
    ambient: { items: [], hash: "h" },
    launchArgs: [],
    ...over,
  });
}

function item(name: string, over: Partial<AmbientItem> = {}): AmbientItem {
  return { surface: "skills", name, source: "~/.agents/skills", executable: false, hideable: false, builtin: false, ...over };
}

function inventory(items: AmbientItem[]): AmbientInventory {
  return { items, hash: digestOf(items) };
}

describe("buildSuit", () => {
  useTempHome();

  it("takes each tree from its origin layer and reports a differing clash (Review Focus 4)", async () => {
    const built = await builtFrom(
      { base: { yaml: "skills: [s]\n", skills: { s: "base" } }, review: { yaml: "skills: [s]\n", skills: { s: "review" } } },
      "base+review",
    );
    expect(fs.readFileSync(path.join(built.trees["skills:s"].root, "SKILL.md"), "utf8")).toBe("review");
    expect(built.trees["skills:s"].layer).toBe("review");
    expect(built.clashes).toEqual(["skills:s differs between base and review; using review"]);
  });

  it("strict refuses a real clash", async () => {
    await expect(
      builtFrom(
        { base: { yaml: "skills: [s]\n", skills: { s: "base" } }, review: { yaml: "skills: [s]\n", skills: { s: "review" } } },
        "base+review",
        { strict: true },
      ),
    ).rejects.toThrow("skills:s differs between base and review; using review");
  });

  it("the same tree in two layers is no clash, strict or not", async () => {
    const built = await builtFrom(
      { base: { yaml: "skills: [s]\n", skills: { s: "same" } }, review: { yaml: "skills: [s]\n", skills: { s: "same" } } },
      "base+review",
      { strict: true },
    );
    expect(built.clashes).toEqual([]);
    expect(built.trees["skills:s"].layer).toBe("review");
  });

  it("hash covers trees, deps and hook origins", async () => {
    const yaml =
      "skills: [s]\nmcp:\n  gh:\n    command: npx\n    args: ['-y', 'gh-mcp@1.2.3']\nhooks:\n  - event: stop\n    command: jq .\n";
    const snaps = await reviewedLayers({ e: { yaml, skills: { s: "one" } }, f: { yaml: "", skills: {} } });
    const build = (s: Record<string, Snapshot>, resolved = resolveLayers(["e", "f"], snapshotLoader(s))) => buildSuit(resolved, s, {});
    const built = build(snaps);
    expect(built.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(build(snaps).hash).toBe(built.hash);

    // One skill text changes: a real re-review gives a new snapshot of e.
    writeLibraryFile("skills", "s", { "SKILL.md": "two" });
    const again = await reviewSuit("e", { interactive: true, confirm: async () => true, print: () => {}, resolver: fakeResolver });
    const changedTree = build({ ...snaps, e: loadSnapshot(again.snapshot) });
    expect(canonicalJson(changedTree.resolved.manifest)).toBe(canonicalJson(built.resolved.manifest));
    expect(changedTree.deps).toEqual(built.deps);
    expect(changedTree.trees["skills:s"].hash).not.toBe(built.trees["skills:s"].hash);
    expect(changedTree.hash).not.toBe(built.hash);

    // One dep's resolvedPath changes.
    const e = snaps.e;
    const deps = e.body.deps.map((d) => (d.kind === "host" && d.spec === "jq" ? { ...d, resolvedPath: "/opt/jq" } : d));
    expect(deps).not.toEqual(e.body.deps);
    const changedDep = build({ ...snaps, e: { ...e, body: { ...e.body, deps } } });
    expect(changedDep.hash).not.toBe(built.hash);

    // The hook's layer changes; nothing else does.
    const resolved = resolveLayers(["e", "f"], snapshotLoader(snaps));
    const moved = { ...resolved, hookOrigins: resolved.hookOrigins.map((h) => ({ ...h, layer: "f" })) };
    const changedOrigin = build(snaps, moved);
    expect(changedOrigin.deps).toEqual(built.deps);
    expect(changedOrigin.hash).not.toBe(built.hash);
  });

  it("deps come from each owner's own layer; inactive drops owners the merged suit has", async () => {
    const snaps = await reviewedLayers({
      base: { yaml: "skills: [s, t]\nmcp:\n  gh:\n    command: npx\n    args: ['-y', 'old-mcp@1.0.0']\n", skills: { s: "s" } },
      review: { yaml: "skills: [t, u]\nmcp:\n  gh:\n    command: npx\n    args: ['-y', 'new-mcp@2.0.0']\n", skills: { t: "t" } },
    });
    const built = buildSuit(resolveLayers(["base", "review"], snapshotLoader(snaps)), snaps, {});
    expect(built.deps.map((d) => `${d.owner} ${d.spec}`)).toEqual(["mcp:gh new-mcp@2.0.0"]);
    // base held t inactive (not in the library yet); review supplies it.
    expect(snaps.base.body.inactive.map((i) => i.key)).toEqual(["skills:t"]);
    expect(Object.keys(built.trees).sort()).toEqual(["skills:s", "skills:t"]);
    expect(built.inactive).toEqual([{ key: "skills:u", reason: "not in library" }]);
  });

  it("refuses a script whose tree comes from a different layer than the server that runs it", async () => {
    writeLibraryFile("skills", "s", { "run.js": "// run\n" });
    const script = path.join(libraryDir(), "skills", "s", "run.js");
    await expect(
      builtFrom(
        {
          base: { yaml: `skills: [s]\nmcp:\n  tool:\n    command: node\n    args: [${q(script)}]\n`, skills: { s: "base" } },
          review: { yaml: "skills: [s]\n", skills: { s: "review" } },
        },
        "base+review",
      ),
    ).rejects.toThrow("mcp:tool runs skills:s/run.js, reviewed with base's tree, but the suit uses review's");
  });
});

describe("assessFromCaps", () => {
  useTempHome();

  it("assessFromCaps: rules replace is not waivable; additive is reported for an empty exclusive suit", async () => {
    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const ambient = {
      items: [{ surface: "skills", name: "amb", source: "~/.agents/skills", executable: false, hideable: false, builtin: false }],
      hash: "h",
    } as AmbientInventory;
    const a = assessFromCaps(
      built,
      fakeCaps({ rulesMode: "replace", surfaces: { skills: { supported: true, visibility: "additive", swap: "resume" } } }),
      ambient,
      "agy",
    );
    expect(a.losses).toEqual([expect.objectContaining({ code: "rules-replace", waivable: false })]);
    expect(a.additive.map((i) => i.name)).toEqual(["amb"]);
  });

  it("a non-hideable built-in item is listed as builtin, never a loss or additive; a non-built-in one is both (spec correction 14)", async () => {
    const built = await builtFrom({ e: { yaml: "permissions:\n  network: deny\n", skills: {} } }, "e");
    const ambient = inventory([
      item("harness-own", { executable: true, builtin: true }),
      item("hidden-own", { executable: true, builtin: true, hideable: true }),
      item("user-tool", { executable: true }),
    ]);
    const caps = fakeCaps({
      surfaces: { skills: { supported: true, visibility: "cannot-hide", swap: "resume" } },
      permissions: { network: { mcp: ["allow"] } },
    });
    const a = assessFromCaps(built, caps, ambient, "agy");
    expect(a.builtin.map((i) => i.name)).toEqual(["harness-own"]);
    expect(a.additive.map((i) => i.name)).toEqual(["user-tool"]);
    // Suit permissions still govern built-ins: the permission loss stays.
    expect(a.losses).toEqual([
      { code: "permission-unenforced", message: "network=deny can't be enforced for mcp on agy", waivable: true },
      expect.objectContaining({ code: "ambient-executable", waivable: true }),
    ]);
    expect(a.losses[1].message).toContain("user-tool");
    expect(a.losses.map((l) => l.message).join("\n")).not.toContain("harness-own");
  });

  it("required hooks on an unsupported event are losses; optional ones are skipped", async () => {
    const yaml =
      "hooks:\n  - event: session_start\n    command: jq .\n  - event: prompt_submit\n    command: jq .\n    optional: true\n  - event: stop\n    command: jq .\n";
    const built = await builtFrom({ e: { yaml, skills: {} } }, "e");
    const [req, opt] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const a = assessFromCaps(built, fakeCaps({ hookEvents: ["stop"] }), inventory([]), "codex");
    expect(a.losses).toEqual([
      { code: "hook-unsupported", message: `required hook ${req} (session_start) can't run on codex: the event isn't supported`, waivable: true },
    ]);
    expect(a.skipped).toEqual([{ key: opt, reason: "prompt_submit hooks aren't supported on codex" }]);
  });

  it("items on an unsupported surface are skipped", async () => {
    const built = await builtFrom(
      { e: { yaml: "skills: [s]\nmcp:\n  web:\n    type: http\n    url: https://example.com/mcp\n", skills: { s: "x" } } },
      "e",
    );
    const caps = fakeCaps({
      surfaces: {
        skills: { supported: false, visibility: "exclusive", swap: "unsupported" },
        mcp: { supported: false, visibility: "exclusive", swap: "unsupported" },
      },
    });
    const a = assessFromCaps(built, caps, inventory([]), "pi");
    expect(a.skipped).toEqual([
      { key: "skills:s", reason: "skills aren't supported on pi" },
      { key: "mcp:web", reason: "MCP servers aren't supported on pi" },
    ]);
    expect(a.losses).toEqual([]);
  });

  it("inherit: ambient reports no additive items and no ambient loss; built-ins are still listed", async () => {
    const built = await builtFrom({ e: { yaml: "inherit: ambient\n", skills: {} } }, "e");
    const ambient = inventory([item("user-tool", { executable: true }), item("harness-own", { builtin: true })]);
    const caps = fakeCaps({ surfaces: { skills: { supported: true, visibility: "additive", swap: "live" } } });
    const a = assessFromCaps(built, caps, ambient, "agy");
    expect(a).toEqual({ losses: [], skipped: [], additive: [], builtin: [ambient.items[1]] });
  });
});

describe("makeCompileInput", () => {
  useTempHome();
  let built: BuiltSuit;
  beforeEach(async () => {
    built = await builtFrom({ e: { yaml: "skills: [s]\n", skills: { s: "x" } } }, "e");
  });

  it("makeCompileInput hash depends on arg order and model", () => {
    const base: Omit<CompileInput, "hash" | "launch" | "launchArgs"> = {
      suit: built,
      harness: "claude",
      harnessVersion: "1",
      adapterVersion: "1",
      entryPoint: "interactive",
      skipped: [],
      ambient: { items: [], hash: "h" },
    };
    expect(makeCompileInput({ ...base, launchArgs: ["-c", "a=1", "-c", "a=2"] }).hash).not.toBe(
      makeCompileInput({ ...base, launchArgs: ["-c", "a=2", "-c", "a=1"] }).hash,
    );
    expect(makeCompileInput({ ...base, launchArgs: [], model: "m1" }).hash).not.toBe(
      makeCompileInput({ ...base, launchArgs: [], model: "m2" }).hash,
    );
  });

  it("the hash leaves out tree roots and an absent model, and covers the ambient inventory", () => {
    const moved: BuiltSuit = {
      ...built,
      trees: Object.fromEntries(Object.entries(built.trees).map(([k, t]) => [k, { ...t, root: `/elsewhere/${k}` }])),
    };
    expect(inputFor(moved).hash).toBe(inputFor(built).hash);
    expect(inputFor(built, { model: undefined }).hash).toBe(inputFor(built).hash);
    expect("model" in inputFor(built, { model: undefined })).toBe(false);
    expect(inputFor(built, { ambient: { items: [], hash: "other" } }).hash).not.toBe(inputFor(built).hash);
  });
});

describe("launch (decision Q1)", () => {
  useTempHome();

  async function launchSuit(): Promise<BuiltSuit> {
    writeLibraryFile("skills", "s", { "run.js": "// run\n" });
    const script = path.join(libraryDir(), "skills", "s", "run.js");
    const yaml = [
      "skills: [s]",
      "mcp:",
      "  gh:",
      "    command: npx",
      "    args: ['-y', 'gh-mcp@1.2.3', '--x']",
      "  tool:",
      "    command: node",
      `    args: [${q(script)}, '--y']`,
      "  web:",
      "    type: http",
      "    url: https://example.com/mcp",
      "hooks:",
      "  - event: stop",
      `    command: ${q(`node ${script} --z`)}`,
      "  - event: stop",
      "    command: jq .",
      "  - event: stop",
      "    command: npx -y hk@1.0.0 --q",
      "",
    ].join("\n");
    return builtFrom({ e: { yaml, skills: { s: "x" } } }, "e");
  }

  it("runs prefetched packages from their copy, rewrites in-tree scripts, keeps the rest", async () => {
    const built = await launchSuit();
    const [scriptHook, jqHook, npxHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const copy = (owner: string): string => {
      const d = built.deps.find((r) => r.owner === owner && r.kind === "npm");
      if (d?.artifact === undefined) throw new Error(`${owner}: no copy`);
      return path.join(depsDir(), d.artifact.id, d.artifact.entry);
    };
    const { launch } = inputFor(built);
    expect(Object.keys(launch).sort()).toEqual(["mcp:gh", "mcp:tool", jqHook, npxHook, scriptHook].sort());
    expect(launch["mcp:gh"]).toEqual({ command: copy("mcp:gh"), args: ["--x"] });
    expect(launch["mcp:tool"]).toEqual({ command: "node", args: [`${ARTIFACT_VAR}/skills/s/run.js`, "--y"] });
    expect(launch[scriptHook]).toEqual({ command: `node '${ARTIFACT_VAR}/skills/s/run.js' --z`, args: [] });
    expect(launch[jqHook]).toEqual({ command: "jq .", args: [] });
    expect(launch[npxHook]).toEqual({ command: `'${copy(npxHook)}' --q`, args: [] });
  });

  it("leaves out owners that are skipped or inactive (C21)", async () => {
    const built = await launchSuit();
    const [scriptHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const suit: BuiltSuit = { ...built, inactive: [...built.inactive, { key: "mcp:tool", reason: "test" }] };
    const { launch } = inputFor(suit, { skipped: [{ key: "mcp:gh", reason: "test" }, { key: scriptHook, reason: "test" }] });
    expect(Object.keys(launch)).not.toContain("mcp:gh");
    expect(Object.keys(launch)).not.toContain("mcp:tool");
    expect(Object.keys(launch)).not.toContain(scriptHook);
    expect(Object.keys(launch)).toHaveLength(2);
  });
});

describe("fake adapter fixture", () => {
  const home = useTempHome();

  it("probes full support with per-entry overrides, inventories nothing by default, and counts calls", async () => {
    const a = makeFakeAdapter({ tested: false, caps: { headless: { rulesMode: "replace" } } });
    const p = await a.probe();
    expect(p).toMatchObject({ binary: "fake", version: "9.9.9", tested: false });
    expect(p.capabilities.headless.rulesMode).toBe("replace");
    expect(p.capabilities.headless.entryPoint).toBe("headless");
    expect(p.capabilities.interactive.rulesMode).toBe("append");
    expect(p.capabilities.interactive.surfaces.skills).toEqual({ supported: true, visibility: "exclusive", swap: "live" });
    expect(await a.inventory("interactive", "/")).toEqual({ items: [], hash: digestOf([]) });
    expect(a.tiers).toEqual({ fast: "fake-fast" });
    expect(a.ownsModel("fake-x")).toBe(true);
    expect(a.ownsModel("claude-x")).toBe(false);
    expect(a.loadProfile("interactive").skillDescCap).toBe(250);

    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const caps = p.capabilities.interactive;
    expect(a.assess({ suit: built, caps, ambient: await a.inventory("interactive", "/"), passthrough: [], cwd: "/" })).toEqual({
      losses: [],
      skipped: [],
      additive: [],
      builtin: [],
    });
    const input = inputFor(built);
    expect(await a.validate(home(), { args: [], env: {}, notes: [] }, input)).toEqual({ kind: "native", ok: true, messages: [] });
    expect(a.calls).toEqual({ compile: 0, validate: 1, assess: 1 });
  });

  it("compile writes the manifest, trees and model, and returns args and env", async () => {
    const built = await builtFrom(
      {
        e: {
          yaml: "skills: [s]\nmcp:\n  gh:\n    command: jq\n    env:\n      TOKEN: ${GH_TOKEN}\n      MODE: fast\n",
          skills: { s: "body" },
        },
      },
      "e",
    );
    const writeDir = path.join(home(), "out");
    const leaky = makeFakeAdapter({ leak: { into: "arg", token: "ghp_leak" } });
    const out = leaky.compile(inputFor(built, { model: "fake-fast", launchArgs: ["--v"] }), { writeDir, finalDir: "/final" });
    expect(out.args).toEqual(["--suit-dir", "/final", "--v", "ghp_leak"]);
    expect(out.env).toEqual({ TOKEN: { template: "${GH_TOKEN}", refs: [{ kind: "env", name: "GH_TOKEN" }] }, MODE: { literal: "fast" } });
    expect(fs.readFileSync(path.join(writeDir, "suit.json"), "utf8")).toBe(canonicalJson(built.resolved.manifest));
    expect(fs.readFileSync(path.join(writeDir, "skills", "s", "SKILL.md"), "utf8")).toBe("body");
    expect(fs.readFileSync(path.join(writeDir, "model.txt"), "utf8")).toBe("fake-fast");
    expect(leaky.calls.compile).toBe(1);

    const fileLeak = makeFakeAdapter({ leak: { into: "file", token: "ghp_leak" } });
    const dir2 = path.join(home(), "out2");
    fileLeak.compile(inputFor(built), { writeDir: dir2, finalDir: "/final" });
    expect(fs.readFileSync(path.join(dir2, "leak.txt"), "utf8")).toBe("ghp_leak");
    const envLeak = makeFakeAdapter({ leak: { into: "env", token: "ghp_leak" } });
    expect(envLeak.compile(inputFor(built), { writeDir: path.join(home(), "out3"), finalDir: "/f" }).env.LEAK).toEqual({ literal: "ghp_leak" });
  });
});
