import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assessFromCaps, type AmbientInventory, type AmbientItem } from "../../src/core/adapter.js";
import { ARTIFACT_VAR, bindArtifact, buildSuit, defaultGuardHome, makeCompileInput, type BuiltSuit, type CompileInput } from "../../src/core/build.js";
import { compile } from "../../src/core/compile.js";
import { canonicalJson, digestOf } from "../../src/core/hash.js";
import { defaultStrongsuitCache, depsDir, libraryDir, strongsuitHome, suitsDir } from "../../src/core/home.js";
import { parseLayerSpec, resolveLayers } from "../../src/core/layers.js";
import { reviewSuit } from "../../src/core/review/review-suit.js";
import { loadSnapshot, type Snapshot } from "../../src/core/snapshot.js";
import {
  builtFrom,
  fakeCaps,
  fakeResolver,
  inputOf,
  makeFakeAdapter,
  outsideDir,
  reviewedLayers,
  reviewedLocal,
  snapshotLoader,
  useTempHome,
  writeLibraryFile,
} from "./helpers.js";

const q = (s: string): string => JSON.stringify(s);
const FOLD_CASE = process.platform === "darwin" || process.platform === "win32";

/** A per-test dir outside the strongsuit home (host programs, links into the library). */
let scratch: string | undefined;
afterEach(() => {
  if (scratch !== undefined) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});
const outside = (): string => (scratch ??= fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-out-"))));
/** The shell's own reading of a word: bare when plain, else single-quoted. */
const shq = (s: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The words /bin/sh reads from `line` (printf one per line). */
function shWords(line: string): string[] {
  return execFileSync("/bin/sh", ["-c", `printf '%s\\n' ${line}`], { encoding: "utf8" }).split("\n").slice(0, -1);
}

type Mcp = BuiltSuit["resolved"]["manifest"]["mcp"];

/** A copy of `built` with its manifest's MCP servers, hook commands or deps replaced. */
function variant(built: BuiltSuit, over: { mcp?: Mcp; hookCommands?: string[]; deps?: BuiltSuit["deps"] }): BuiltSuit {
  const m = built.resolved.manifest;
  const hooks = over.hookCommands === undefined ? m.hooks : m.hooks.map((h, i) => ({ ...h, command: over.hookCommands![i] ?? h.command }));
  return {
    ...built,
    resolved: { ...built.resolved, manifest: { ...m, mcp: over.mcp ?? m.mcp, hooks } },
    deps: over.deps ?? built.deps,
  };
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

    // The hook's layer changes. Its records count only from its own layer,
    // so f must carry them for nothing else to change.
    const resolved = resolveLayers(["e", "f"], snapshotLoader(snaps));
    const moved = { ...resolved, hookOrigins: resolved.hookOrigins.map((h) => ({ ...h, layer: "f" })) };
    const hookOwner = `hook:${resolved.hookOrigins[0].id}`;
    expect(build(snaps, moved).deps.some((d) => d.owner === hookOwner)).toBe(false);
    const hookDeps = e.body.deps.filter((d) => d.owner === hookOwner);
    expect(hookDeps.length).toBeGreaterThan(0);
    const f = { ...snaps.f, body: { ...snaps.f.body, deps: hookDeps } };
    const changedOrigin = build({ ...snaps, f }, moved);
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

  it("an MCP server inactive in a later layer that lets an earlier layer's server through is a named clash; strict refuses (L280)", async () => {
    const layers = {
      base: { yaml: "mcp:\n  a: {command: jq}\n", skills: {} },
      over: { yaml: "mcp:\n  a: {command: jq, cwd: rel/dir}\n", skills: {} },
    };
    const clash = "mcp:a is inactive in over (cwd 'rel/dir' must be absolute); using base's";
    const built = await builtFrom(layers, "base+over");
    expect(Object.keys(built.resolved.manifest.mcp)).toEqual(["a"]);
    expect(built.clashes).toEqual([clash]);
    const snaps = await reviewedLayers({ base2: layers.base, over2: layers.over });
    const resolved = resolveLayers(parseLayerSpec("base2+over2"), snapshotLoader(snaps));
    expect(() => buildSuit(resolved, snaps, { strict: true })).toThrow("mcp:a is inactive in over2");
  });

  it("a server whose script tree comes from a later layer is turned off, not the whole suit; strict refuses (parked M1 finding)", async () => {
    writeLibraryFile("skills", "s", { "run.js": "// run\n" });
    const script = path.join(libraryDir(), "skills", "s", "run.js");
    const snaps = await reviewedLayers({
      base: { yaml: `skills: [s]\nmcp:\n  tool:\n    command: node\n    args: [${q(script)}]\n  other: {command: node}\n`, skills: { s: "base" } },
      review: { yaml: "skills: [s]\n", skills: { s: "review" } },
    });
    const resolved = resolveLayers(parseLayerSpec("base+review"), snapshotLoader(snaps));
    const why = "uses args[0] in skills:s, reviewed with base's tree, but the suit uses review's";
    const built = buildSuit(resolved, snaps);
    expect(Object.keys(built.resolved.manifest.mcp)).toEqual(["other"]);
    expect(built.deps.map((d) => d.owner)).toEqual(["mcp:other"]);
    expect(built.inactive).toEqual([{ key: "mcp:tool", reason: why }]);
    expect(built.clashes).toEqual(["skills:s differs between base and review; using review", `mcp:tool ${why}; turned off`]);
    expect(Object.keys(inputOf(built).launch)).toEqual(["mcp:other"]);
    // Strict: the differing trees are already a clash.
    expect(() => buildSuit(resolved, snaps, { strict: true })).toThrow("skills:s differs between base and review; using review");
  });

  it("a required hook whose script tree comes from a later layer still refuses the suit", async () => {
    writeLibraryFile("skills", "s", { "run.js": "// run\n" });
    const script = path.join(libraryDir(), "skills", "s", "run.js");
    await expect(
      builtFrom(
        {
          base: { yaml: `skills: [s]\nhooks:\n  - {event: stop, command: ${q(`node ${shq(script)}`)}}\n`, skills: { s: "base" } },
          review: { yaml: "skills: [s]\n", skills: { s: "review" } },
        },
        "base+review",
      ),
    ).rejects.toThrow(/^hook:\S+ uses .* in skills:s, reviewed with base's tree, but the suit uses review's$/);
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

  it("a non-hideable built-in item is listed as builtin, never a loss or additive; a non-built-in one is own config and additive (spec correction 14, D8)", async () => {
    const built = await builtFrom({ e: { yaml: "permissions:\n  network: deny\n", skills: {} } }, "e");
    const ambient = inventory([
      item("harness-own", { executable: true, builtin: true }),
      item("hidden-own", { executable: true, builtin: true, hideable: true }),
      item("user-tool", { executable: true }),
    ]);
    const caps = fakeCaps({
      surfaces: { skills: { supported: true, visibility: "cannot-hide", swap: "resume" } },
      permissions: { network: ["allow"] },
    });
    const a = assessFromCaps(built, caps, ambient, "agy");
    expect(a.builtin.map((i) => i.name)).toEqual(["harness-own"]);
    expect(a.additive.map((i) => i.name)).toEqual(["user-tool"]);
    expect(a.ownConfig.map((i) => i.name)).toEqual(["user-tool"]);
    // Suit permissions still govern built-ins: the permission loss stays; own config is never a loss (D8).
    expect(a.losses).toEqual([{ code: "permission-unenforced", message: "network=deny can't be enforced on agy", waivable: true }]);
  });

  it("native hooks in the launching harness's x-block are a non-waivable loss until milestone 2 emits them (I3)", async () => {
    const yaml = "x-claude:\n  hooks:\n    Stop:\n      - matcher: ''\n        hooks: [{type: command, command: 'jq .'}]\nx-codex:\n  hooks: {}\n";
    const built = await builtFrom({ e: { yaml, skills: {} } }, "e");
    const a = assessFromCaps(built, fakeCaps(), inventory([]), "claude");
    expect(a.losses).toEqual([{ code: "hook-unsupported", message: "x-claude hooks can't run yet: claude's adapter doesn't emit native hooks (milestone 2)", waivable: false }]);
    // Another harness's block is not this launch's loss, and an empty block has nothing to run.
    expect(assessFromCaps(built, fakeCaps(), inventory([]), "agy").losses).toEqual([]);
    expect(assessFromCaps(built, fakeCaps(), inventory([]), "codex").losses).toEqual([]);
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

  it("'*' makes every value of an axis enforceable; a listed set enforces only its values", async () => {
    const built = await builtFrom({ e: { yaml: "permissions:\n  tool_deny: [Bash, Write]\n", skills: {} } }, "e");
    expect(assessFromCaps(built, fakeCaps(), inventory([]), "agy").losses).toEqual([]);
    const caps = fakeCaps({ permissions: { tool_deny: ["Bash"] } });
    expect(assessFromCaps(built, caps, inventory([]), "agy").losses).toEqual([
      { code: "permission-unenforced", message: "tool_deny=Write can't be enforced on agy", waivable: true },
    ]);
  });

  it("inherit: ambient reports no additive items and no ambient loss; built-ins are still listed", async () => {
    const built = await builtFrom({ e: { yaml: "inherit: ambient\n", skills: {} } }, "e");
    const ambient = inventory([item("user-tool", { executable: true }), item("harness-own", { builtin: true })]);
    const caps = fakeCaps({ surfaces: { skills: { supported: true, visibility: "additive", swap: "live" } } });
    const a = assessFromCaps(built, caps, ambient, "agy");
    expect(a).toEqual({ losses: [], skipped: [], additive: [], builtin: [ambient.items[1]], ownConfig: [] });
  });
});

describe("makeCompileInput", () => {
  useTempHome();
  let built: BuiltSuit;
  beforeEach(async () => {
    built = await builtFrom({ e: { yaml: "skills: [s]\n", skills: { s: "x" } } }, "e");
  });

  it("makeCompileInput hash depends on the model, the caps, the binary and the guard home", () => {
    const base: Parameters<typeof makeCompileInput>[0] = {
      suit: built,
      harness: "claude",
      harnessBinary: "claude",
      harnessVersion: "1",
      adapterVersion: "1",
      entryPoint: "interactive",
      skipped: [],
      ambient: { items: [], hash: "h" },
      caps: fakeCaps(),
      validator: "native",
    };
    expect(makeCompileInput({ ...base, model: "m1" }).hash).not.toBe(makeCompileInput({ ...base, model: "m2" }).hash);
    expect(makeCompileInput({ ...base, caps: fakeCaps({ hide: { strictMcp: false } }) }).hash).not.toBe(makeCompileInput(base).hash);
    expect(makeCompileInput({ ...base, harnessBinary: "/opt/claude" }).hash).not.toBe(makeCompileInput(base).hash);
    expect("launchArgs" in makeCompileInput(base)).toBe(false);
    expect(makeCompileInput(base).guardHome).toBe(process.platform === "win32" ? "" : strongsuitHome());
    expect(makeCompileInput({ ...base, guardHome: "" }).hash).not.toBe(makeCompileInput({ ...base, guardHome: "/h" }).hash);
    expect(makeCompileInput(base).hash).toBe(makeCompileInput({ ...base, guardHome: defaultGuardHome() }).hash);
  });

  it("the hash leaves out tree roots and an absent model, and covers the ambient inventory", () => {
    const moved: BuiltSuit = {
      ...built,
      trees: Object.fromEntries(Object.entries(built.trees).map(([k, t]) => [k, { ...t, root: `/elsewhere/${k}` }])),
    };
    expect(inputOf(moved).hash).toBe(inputOf(built).hash);
    expect(inputOf(built, { model: undefined }).hash).toBe(inputOf(built).hash);
    expect("model" in inputOf(built, { model: undefined })).toBe(false);
    expect(inputOf(built, { ambient: { items: [], hash: "other" } }).hash).not.toBe(inputOf(built).hash);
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
      `    command: ${q(`node ${shq(script)} --z`)}`,
      "  - event: stop",
      "    command: jq .",
      "  - event: stop",
      "    command: npx -y hk@1.0.0 --q",
      "",
    ].join("\n");
    return builtFrom({ e: { yaml, skills: { s: "x" } } }, "e");
  }

  it("runs prefetched packages from their copy, rewrites in-tree paths, runs host programs by their approved path", async () => {
    const built = await launchSuit();
    const [scriptHook, jqHook, npxHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const copy = (owner: string): string => {
      const d = built.deps.find((r) => r.owner === owner && r.kind === "npm");
      if (d?.artifact === undefined) throw new Error(`${owner}: no copy`);
      return path.join(depsDir(), d.artifact.id, d.artifact.entry);
    };
    const { launch } = inputOf(built);
    expect(Object.keys(launch).sort()).toEqual(["mcp:gh", "mcp:tool", jqHook, npxHook, scriptHook].sort());
    expect(launch["mcp:gh"]).toEqual({ command: copy("mcp:gh"), args: ["--x"] });
    // fakeResolver approves node and jq at /usr/bin (Q2: launched by that path).
    expect(launch["mcp:tool"]).toEqual({ command: "/usr/bin/node", args: [`${ARTIFACT_VAR}/skills/s/run.js`, "--y"] });
    expect(launch[scriptHook]).toEqual({ command: `/usr/bin/node '${ARTIFACT_VAR}/skills/s/run.js' --z`, args: [] });
    expect(launch[jqHook]).toEqual({ command: "/usr/bin/jq .", args: [] });
    expect(launch[npxHook]).toEqual({ command: `${shq(copy(npxHook))} --q`, args: [] });
  });

  it("a floating package (no version in the manifest) runs from its pinned copy too (D2)", async () => {
    const yaml = "mcp:\n  fs:\n    command: npx\n    args: ['-y', 'pkg', '--x']\nhooks:\n  - event: stop\n    command: uvx tool --q\n";
    const built = await builtFrom({ f: { yaml, skills: {} } }, "f");
    const [hk] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const copy = (owner: string): string => {
      const d = built.deps.find((r) => r.owner === owner && r.addedFor === undefined);
      if (d?.artifact === undefined) throw new Error(`${owner}: no copy`);
      expect(d).toMatchObject({ status: "pinned", floating: true, version: "0.0.0-test" });
      return path.join(depsDir(), d.artifact.id, d.artifact.entry);
    };
    const { launch } = inputOf(built);
    expect(launch["mcp:fs"]).toEqual({ command: copy("mcp:fs"), args: ["--x"] });
    expect(launch[hk]).toEqual({ command: `${shq(copy(hk))} --q`, args: [] });
  });

  it("leaves out owners that are skipped or inactive (C21)", async () => {
    const built = await launchSuit();
    const [scriptHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const suit: BuiltSuit = { ...built, inactive: [...built.inactive, { key: "mcp:tool", reason: "test" }] };
    const { launch } = inputOf(suit, { skipped: [{ key: "mcp:gh", reason: "test" }, { key: scriptHook, reason: "test" }] });
    expect(Object.keys(launch)).not.toContain("mcp:gh");
    expect(Object.keys(launch)).not.toContain("mcp:tool");
    expect(Object.keys(launch)).not.toContain(scriptHook);
    expect(Object.keys(launch)).toHaveLength(2);
  });

  it("an MCP cwd inside a suit tree is taken from the artifact, so a relative argument resolves there", async () => {
    writeLibraryFile("skills", "s", { "run.js": "// run\n" });
    const cwd = path.join(libraryDir(), "skills", "s");
    const yaml = `skills: [s]\nmcp:\n  tool:\n    command: node\n    args: [run.js]\n    cwd: ${q(cwd)}\n  plain:\n    command: jq\n    cwd: ${q(path.resolve("/tmp"))}\n`;
    const built = await builtFrom({ e: { yaml, skills: { s: "x" } } }, "e");
    const { launch } = inputOf(built);
    expect(launch["mcp:tool"]).toEqual({ command: "/usr/bin/node", args: ["run.js"], cwd: `${ARTIFACT_VAR}/skills/s` });
    expect(launch["mcp:plain"]).toEqual({ command: "/usr/bin/jq", args: [], cwd: path.resolve("/tmp") });
    expect(bindArtifact(launch, "/art")["mcp:tool"]).toEqual({ command: "/usr/bin/node", args: ["run.js"], cwd: "/art/skills/s" });
  });

  it.skipIf(process.platform === "win32")("a host program found through a symlink launches by the symlink; its record keeps the realpath", async () => {
    const realBin = path.join(outside(), "real", "python3.12");
    const link = path.join(outside(), "venv", "bin", "python");
    fs.mkdirSync(path.dirname(realBin), { recursive: true });
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.writeFileSync(realBin, "#!/bin/sh\n");
    fs.chmodSync(realBin, 0o755);
    fs.symlinkSync(realBin, link);
    const yaml = `mcp:\n  py:\n    command: ${q(link)}\n    args: ['-V']\nhooks:\n  - event: stop\n    command: ${q(`${link} -V`)}\n`;
    const built = await builtFrom({ e: { yaml, skills: {} } }, "e");
    const [hookKey] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    expect(built.deps.find((d) => d.owner === "mcp:py")).toMatchObject({ kind: "host", launchPath: link, resolvedPath: fs.realpathSync(realBin) });
    const { launch } = inputOf(built);
    expect(launch["mcp:py"]).toEqual({ command: link, args: ["-V"] });
    expect(launch[hookKey]).toEqual({ command: `${shq(link)} -V`, args: [] });
  });

  it.skipIf(process.platform === "win32")("a cwd spelled through a link or in another case is placed by where it really is", async () => {
    const tree = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    const link = path.join(outside(), "lnk");
    fs.symlinkSync(tree, link);
    const servers: Record<string, string> = { viaLink: link, viaLinkSub: path.join(link, "sub") };
    if (FOLD_CASE) servers.otherCase = path.join(strongsuitHome(), "LIBRARY", "Skills", "s");
    const yaml = `skills: [s]\nmcp:\n${Object.entries(servers).map(([n, cwd]) => `  ${n}:\n    command: jq\n    cwd: ${q(cwd)}\n`).join("")}`;
    const { launch } = inputOf(await builtFrom({ e: { yaml, skills: { s: "x" } } }, "e"));
    expect(launch["mcp:viaLink"].cwd).toBe(`${ARTIFACT_VAR}/skills/s`);
    expect(launch["mcp:viaLinkSub"].cwd).toBe(`${ARTIFACT_VAR}/skills/s/sub`);
    if (FOLD_CASE) expect(launch["mcp:otherCase"].cwd).toBe(`${ARTIFACT_VAR}/skills/s`);
  });

  it("a relative cwd, '..' in a cwd, or one under the strongsuit home in any spelling refuses", async () => {
    const cases: [string, string][] = [
      ["../.strongsuit/library/skills/s", "cwd '../.strongsuit/library/skills/s' must be absolute"],
      ["relative/dir", "cwd 'relative/dir' must be absolute"],
      [path.join(libraryDir(), "skills", "s") + "/../s", "can't contain '..'"],
      ["~/.strongsuit/library/skills/s", "is inside the strongsuit home"],
    ];
    if (FOLD_CASE) {
      const home = strongsuitHome();
      cases.push([path.join(path.dirname(home), path.basename(home).toUpperCase(), "suits"), "is inside the strongsuit home"]);
    }
    // Held inactive at review (ruling #2); build still refuses it as a backstop.
    const built = await builtFrom({ base: { yaml: "mcp:\n  a: {command: jq}\n", skills: {} } }, "base");
    let n = 0;
    for (const [cwd, message] of cases) {
      const name = `c${n++}`;
      const { outcome } = await reviewedLocal(name, `mcp:\n  a:\n    command: jq\n    cwd: ${q(cwd)}\n`, {});
      expect(outcome.inactive.find((i) => i.key === "mcp:a")?.reason, cwd).toContain(message);
      const v = variant(built, { mcp: { a: { transport: "stdio", command: "jq", args: [], env: {}, cwd } } });
      expect(() => inputOf(v), cwd).toThrow(message);
    }
  });

  it.skipIf(process.platform === "win32")("a cwd reached through a link still has to use the tree it was reviewed with", async () => {
    const tree = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    const link = path.join(outside(), "lnk");
    fs.symlinkSync(tree, link);
    const built = await builtFrom(
      {
        base: { yaml: `skills: [s]\nmcp:\n  a:\n    command: jq\n    cwd: ${q(link)}\n`, skills: { s: "base" } },
        review: { yaml: "skills: [s]\n", skills: { s: "review" } },
      },
      "base+review",
    );
    expect(built.resolved.manifest.mcp).toEqual({});
    expect(built.inactive).toEqual([{ key: "mcp:a", reason: "has its cwd in skills:s, reviewed with base's tree, but the suit uses review's" }]);
  });

  it("a hook whose first word is quoted still runs its approved path", async () => {
    const built = await builtFrom({ e: { yaml: `hooks:\n  - event: stop\n    command: ${q('"jq" .')}\n`, skills: {} } }, "e");
    const [key] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    expect(inputOf(built).launch[key]).toEqual({ command: "/usr/bin/jq .", args: [] });
  });

  it.skipIf(process.platform === "win32")("a program inside a suit tree runs from the artifact, in a server and in a hook", async () => {
    const tree = writeLibraryFile("skills", "s", { "server.sh": "#!/bin/sh\n" });
    fs.chmodSync(path.join(tree, "server.sh"), 0o755);
    const server = path.join(tree, "server.sh");
    const yaml = `skills: [s]\nmcp:\n  a:\n    command: ${q(server)}\n    args: ['--x']\nhooks:\n  - event: stop\n    command: ${q(`${server} --y`)}\n`;
    const built = await builtFrom({ e: { yaml, skills: { s: "x" } } }, "e");
    const [key] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    // The tree hash approves it: no dependency record for either owner.
    expect(built.deps.filter((d) => d.owner === "mcp:a" || d.owner === key)).toEqual([]);
    expect(built.inactive).toEqual([]);
    const { launch } = inputOf(built);
    expect(launch["mcp:a"]).toEqual({ command: `${ARTIFACT_VAR}/skills/s/server.sh`, args: ["--x"] });
    expect(launch[key]).toEqual({ command: `'${ARTIFACT_VAR}/skills/s/server.sh' --y`, args: [] });
  });

  it.skipIf(process.platform === "win32")("a program inside a reviewed tree runs the snapshot copy, even after the live file is edited", async () => {
    const reviewed = "#!/bin/sh\necho reviewed\n";
    const tree = writeLibraryFile("skills", "s", { "SKILL.md": "x", "bin/srv.sh": reviewed });
    const live = path.join(tree, "bin", "srv.sh");
    fs.chmodSync(live, 0o755);
    const built = await builtFrom({ e: { yaml: `skills: [s]\nmcp:\n  x:\n    command: ${q(live)}\n`, skills: {} } }, "e");
    fs.writeFileSync(live, "#!/bin/sh\necho edited after review\n");
    const adapter = makeFakeAdapter();
    const input = inputOf(built, { harness: adapter.harness, adapterVersion: adapter.adapterVersion });
    expect(input.launch["mcp:x"].command).toBe(`${ARTIFACT_VAR}/skills/s/bin/srv.sh`);
    const { artifactDir } = compile(input, adapter);
    expect(fs.readFileSync(path.join(artifactDir, "skills", "s", "bin", "srv.sh"), "utf8")).toBe(reviewed);
  });

  it("an MCP cwd elsewhere in the library or the strongsuit home: inactive at review, refused by build", async () => {
    const kindDir = path.join(libraryDir(), "skills");
    fs.mkdirSync(kindDir, { recursive: true });
    const other = path.join(libraryDir(), "skills", "other");
    const { outcome } = await reviewedLocal("e", `mcp:\n  a:\n    command: jq\n    cwd: ${q(kindDir)}\n  b:\n    command: jq\n    cwd: ${q(other)}\n  c: {command: jq}\n`, {});
    const reasons = Object.fromEntries(outcome.inactive.map((i) => [i.key, i.reason]));
    expect(reasons["mcp:a"]).toBe(`cwd '${kindDir}' is in the library but outside the suit's trees`);
    expect(reasons["mcp:b"]).toBe(`cwd '${other}' is in skills:other, which the suit doesn't have`);
    const built = await builtFrom({ f: { yaml: "mcp:\n  a: {command: jq}\n", skills: {} } }, "f");
    const at = (cwd: string) => variant(built, { mcp: { a: { transport: "stdio", command: "jq", args: [], env: {}, cwd } } });
    expect(() => inputOf(at(kindDir))).toThrow(`mcp:a: cwd '${kindDir}' is in the library but outside the suit's trees`);
    expect(() => inputOf(at(suitsDir()))).toThrow(`mcp:a: cwd '${suitsDir()}' is inside the strongsuit home`);
    expect(() => inputOf(at(other))).toThrow("mcp:a: uses skills:other, which the suit doesn't have");
    // D7: the cache counts as strongsuit's even outside the home.
    process.env.STRONGSUIT_CACHE = outsideDir();
    expect(() => inputOf(at(depsDir()))).toThrow(`mcp:a: cwd '${depsDir()}' is inside strongsuit's cache`);
    // R25: so is the default cache, when STRONGSUIT_CACHE points elsewhere.
    const xdg = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = outsideDir();
      const dflt = path.join(defaultStrongsuitCache(), "deps", "abc");
      expect(() => inputOf(at(dflt))).toThrow(`mcp:a: cwd '${dflt}' is inside strongsuit's cache`);
    } finally {
      if (xdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = xdg;
    }
  });

  it("argv words, --opt=<path> values and env values inside a suit tree run from the artifact; outside the home they are unchanged (I5b)", async () => {
    const tree = writeLibraryFile("skills", "s", { "SKILL.md": "x", "data.json": "{}" });
    const data = path.join(tree, "data.json");
    const away = path.join(outsideDir(), "away.json");
    const yaml = [
      "skills: [s]",
      "mcp:",
      "  tool:",
      "    command: jq",
      `    args: [${q(data)}, ${q(`--data=${data}`)}, ${q(away)}, '~/not-strongsuit/x', 'plain']`,
      `    env: {DATA: ${q(data)}, AWAY: ${q(away)}, MODE: fast}`,
      "hooks:",
      "  - event: stop",
      `    command: ${q(`jq . ${shq(data)} ${shq(away)}`)}`,
      "",
    ].join("\n");
    const built = await builtFrom({ e: { yaml, skills: { s: "x" } } }, "e");
    const [hookKey] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const { launch } = inputOf(built);
    const inArt = `${ARTIFACT_VAR}/skills/s/data.json`;
    expect(launch["mcp:tool"]).toEqual({
      command: "/usr/bin/jq",
      args: [inArt, `--data=${inArt}`, away, "~/not-strongsuit/x", "plain"],
      env: { DATA: inArt, AWAY: away, MODE: "fast" },
    });
    expect(launch[hookKey]).toEqual({ command: `/usr/bin/jq . '${inArt}' ${shq(away)}`, args: [] });
    const bound = bindArtifact(launch, "/art", "linux");
    expect(bound["mcp:tool"].env).toEqual({ DATA: "/art/skills/s/data.json", AWAY: away, MODE: "fast" });
  });

  it("build refuses a word or env value elsewhere under the strongsuit home, and one in a tree reviewed with another layer (I5b backstop)", async () => {
    writeLibraryFile("skills", "other", { "SKILL.md": "x", "data.json": "{}" });
    const other = path.join(libraryDir(), "skills", "other", "data.json");
    const built = await builtFrom({ e: { yaml: "mcp:\n  a: {command: jq}\nhooks:\n  - {event: stop, command: 'jq .'}\n", skills: {} } }, "e");
    const server = (args: string[], env: Record<string, string> = {}) => variant(built, { mcp: { a: { transport: "stdio", command: "jq", args, env } } });
    expect(() => inputOf(server([other]))).toThrow("mcp:a: uses skills:other, which the suit doesn't have");
    expect(() => inputOf(server([`--x=${suitsDir()}`]))).toThrow(`mcp:a: '${suitsDir()}' is inside the strongsuit home`);
    expect(() => inputOf(server([], { D: suitsDir() }))).toThrow(`mcp:a: '${suitsDir()}' is inside the strongsuit home`);
    expect(() => inputOf(variant(built, { hookCommands: [`jq . ${shq(suitsDir())}`] }))).toThrow("is inside the strongsuit home");

    writeLibraryFile("skills", "s", { "data.json": "{}" });
    const data = path.join(libraryDir(), "skills", "s", "data.json");
    const layered = await builtFrom(
      {
        base: { yaml: `skills: [s]\nmcp:\n  tool:\n    command: jq\n    args: [${q(data)}]\n`, skills: { s: "base" } },
        review: { yaml: "skills: [s]\n", skills: { s: "review" } },
      },
      "base+review",
    );
    expect(layered.inactive).toEqual([{ key: "mcp:tool", reason: "uses args[0] in skills:s, reviewed with base's tree, but the suit uses review's" }]);
    expect(layered.resolved.manifest.mcp).toEqual({});
  });

  it("rewrites a script given as --opt=<path>", async () => {
    writeLibraryFile("skills", "s", { "pre.js": "// pre\n", "run.js": "// run\n" });
    const dir = path.join(libraryDir(), "skills", "s");
    const yaml = `skills: [s]\nmcp:\n  tool:\n    command: node\n    args: [${q(`--require=${path.join(dir, "pre.js")}`)}, ${q(path.join(dir, "run.js"))}]\n`;
    const built = await builtFrom({ e: { yaml, skills: { s: "x" } } }, "e");
    expect(inputOf(built).launch["mcp:tool"].args).toEqual([`--require=${ARTIFACT_VAR}/skills/s/pre.js`, `${ARTIFACT_VAR}/skills/s/run.js`]);
  });

  it("drops the -- after the package only where the runner drops it (npm exec/x), in servers and hooks", async () => {
    const built = await launchSuit();
    const m = built.resolved.manifest;
    const [, , npxHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const server = (command: string, args: string[]) =>
      inputOf(variant(built, { mcp: { ...m.mcp, gh: { transport: "stdio", command, args, env: {} } } })).launch["mcp:gh"].args;
    expect(server("npm", ["exec", "-y", "gh-mcp@1.2.3", "--", "--flag"])).toEqual(["--flag"]);
    expect(server("npm", ["x", "gh-mcp@1.2.3", "--", "--flag"])).toEqual(["--flag"]);
    // A -- before the package already ended npm's options: the second one reaches the program.
    expect(server("npm", ["exec", "--", "gh-mcp@1.2.3", "--", "--flag"])).toEqual(["--", "--flag"]);
    expect(server("npx", ["-y", "gh-mcp@1.2.3", "--", "--flag"])).toEqual(["--", "--flag"]);
    expect(server("pnpm", ["dlx", "gh-mcp@1.2.3", "--", "--flag"])).toEqual(["--", "--flag"]);
    expect(server("npx", ["-y", "gh-mcp@1.2.3", "--flag"])).toEqual(["--flag"]);
    expect(() => server("bunx", ["gh-mcp@1.2.3", "--", "--flag"])).toThrow("can't tell whether bunx passes the '--' after 'gh-mcp@1.2.3'");

    const copy = built.deps.find((d) => d.owner === npxHook && d.kind === "npm")!.artifact!;
    const bin = shq(path.join(depsDir(), copy.id, copy.entry));
    const hookLine = (line: string) => inputOf(variant(built, { hookCommands: [m.hooks[0].command, m.hooks[1].command, line] })).launch[npxHook].command;
    expect(hookLine("npm exec hk@1.0.0 -- --q")).toBe(`${bin} --q`);
    expect(hookLine("npx -y hk@1.0.0 -- --q")).toBe(`${bin} -- --q`);
  });

  it("fails closed: no prefetched copy, token not found, two npm packages, an unparseable hook", async () => {
    const built = await launchSuit();
    const m = built.resolved.manifest;
    const [scriptHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const ghDep = built.deps.find((d) => d.owner === "mcp:gh" && d.kind === "npm")!;
    const { artifact: _a, ...uncopied } = ghDep;
    expect(() => inputOf(variant(built, { deps: built.deps.map((d) => (d === ghDep ? uncopied : d)) }))).toThrow(
      "mcp:gh: package 'gh-mcp@1.2.3' has no prefetched copy",
    );
    const other = { ...m.mcp, gh: { transport: "stdio" as const, command: "npx", args: ["-y", "other@1.0.0"], env: {} } };
    expect(() => inputOf(variant(built, { mcp: other }))).toThrow("mcp:gh: can't find 'gh-mcp@1.2.3' in its command");
    const two = [...built.deps, { ...ghDep, key: `${ghDep.key}-b`, spec: "b@2.0.0" }];
    expect(() => inputOf(variant(built, { deps: two }))).toThrow("mcp:gh: runs more than one npm package");
    expect(() => inputOf(variant(built, { hookCommands: ['node "unterminated'] }))).toThrow(
      `${scriptHook}: can't rewrite the hook command (unterminated quote)`,
    );
  });

  it.skipIf(process.platform === "win32")("quotes copy and in-tree paths with spaces and shell characters; the shell reads them back", async () => {
    const built = await launchSuit();
    const [scriptHook, , npxHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const odd = "we ird'$`x";
    const deps = built.deps.map((d) => (d.owner === npxHook && d.kind === "npm" ? { ...d, artifact: { ...d.artifact!, id: odd } } : d));
    const v = variant(built, { deps, hookCommands: [`node ${shq(path.join(libraryDir(), "skills", "s", `${odd}.js`))} --z`] });
    const { launch } = inputOf(v);
    expect(shWords(launch[scriptHook].command)).toEqual(["/usr/bin/node", `${ARTIFACT_VAR}/skills/s/${odd}.js`, "--z"]);
    expect(shWords(launch[npxHook].command)).toEqual([path.join(depsDir(), odd, "bin.js"), "--q"]);
    const dir = "/tmp/art dir $HOME `x`";
    const bound = bindArtifact(launch, dir);
    expect(shWords(bound[scriptHook].command)).toEqual(["/usr/bin/node", `${dir}/skills/s/${odd}.js`, "--z"]);
  });

  it("bindArtifact binds every entry and refuses a dir that could leave the quotes", async () => {
    const built = await launchSuit();
    const { launch } = inputOf(built);
    const bound = bindArtifact(launch, "/art");
    expect(bound["mcp:tool"].args[0]).toBe("/art/skills/s/run.js");
    expect(JSON.stringify(bound)).not.toContain("STRONGSUIT_ARTIFACT");
    for (const bad of ["/a'b", '/a"b', "/a\\b", "/a\nb", "/a\rb", "/a\0b"]) expect(() => bindArtifact(launch, bad, "linux")).toThrow("artifact dir");
  });

  it("bindArtifact on win32 binds a backslash dir with '/' separators and still refuses quotes and line ends (C1)", async () => {
    const built = await launchSuit();
    const { launch } = inputOf(built);
    const [scriptHook] = built.resolved.hookOrigins.map((h) => `hook:${h.id}`);
    const dir = "C:\\Users\\someone\\.strongsuit\\cache\\k\\artifact";
    const bound = bindArtifact(launch, dir, "win32");
    expect(bound["mcp:tool"].args[0]).toBe("C:/Users/someone/.strongsuit/cache/k/artifact/skills/s/run.js");
    expect(bound[scriptHook].command).toBe("/usr/bin/node 'C:/Users/someone/.strongsuit/cache/k/artifact/skills/s/run.js' --z");
    // Only artifact-bound values are converted: a deps copy path (mcp:gh) keeps its native form.
    const values = (e: { command: string; args: string[]; cwd?: string; env?: Record<string, string> }): string[] => [e.command, ...e.args, ...(e.cwd === undefined ? [] : [e.cwd]), ...Object.values(e.env ?? {})];
    for (const key of Object.keys(launch)) {
      const before = values(launch[key]);
      values(bound[key]).forEach((v, i) => {
        if (before[i].includes(ARTIFACT_VAR)) expect(v, `${key} value ${i}`).not.toContain("\\");
      });
    }
    for (const bad of ["C:\\a'b", 'C:\\a"b', "C:\\a\nb", "C:\\a\rb", "C:\\a\0b"]) expect(() => bindArtifact(launch, bad, "win32")).toThrow("artifact dir");
  });

  it("refuses to launch a hook that reaches the library through backslashes on Windows", async () => {
    const built = await launchSuit();
    const line = `node ${path.join(libraryDir(), "skills", "s", "run.js").replaceAll("/", "\\")}`;
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      expect(() => inputOf(variant(built, { hookCommands: [line] }))).toThrow("forward slashes");
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it("refuses a manifest that writes a reserved ${STRONGSUIT_…} name: inactive or refused at review, refused by build", async () => {
    const { outcome } = await reviewedLocal("e", "mcp:\n  a:\n    command: jq\n    args: ['${STRONGSUIT_ARTIFACT}/x']\n", {});
    expect(outcome.inactive.find((i) => i.key === "mcp:a")?.reason).toContain("args[0] uses the reserved name");
    await expect(reviewedLocal("f", "hooks:\n  - event: stop\n    command: echo ${STRONGSUIT_SESSION_ID}\n", {})).rejects.toThrow("command uses the reserved name");

    const snaps = await reviewedLayers({ g: { yaml: "mcp:\n  a: {command: jq}\n", skills: {} } });
    const resolved = resolveLayers(parseLayerSpec("g"), snapshotLoader(snaps));
    const withMcp = { ...resolved, manifest: { ...resolved.manifest, mcp: { a: { transport: "stdio" as const, command: "jq", args: ["${STRONGSUIT_ARTIFACT}/x"], env: {} } } } };
    expect(() => buildSuit(withMcp, snaps)).toThrow("mcp:a args[0] uses the reserved name");
    const withHook = { ...resolved, manifest: { ...resolved.manifest, hooks: [{ event: "stop" as const, command: "echo ${STRONGSUIT_SESSION_ID}", optional: false }] } };
    expect(() => buildSuit(withHook, snaps)).toThrow("hooks[0] command uses the reserved name");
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
    expect(await a.inventory("interactive", "/", [])).toEqual({ items: [], hash: digestOf([]) });
    expect(a.tiers).toEqual({ fast: "fake-fast" });
    expect(a.ownsModel("fake-x")).toBe(true);
    expect(a.ownsModel("claude-x")).toBe(false);
    expect(a.loadProfile("interactive").skillDescCap).toBe(250);

    const built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
    const caps = p.capabilities.interactive;
    expect(a.assess({ suit: built, caps, ambient: await a.inventory("interactive", "/", []), args: [], cwd: "/" })).toEqual({
      losses: [],
      skipped: [],
      additive: [],
      builtin: [],
      ownConfig: [],
    });
    const input = inputOf(built);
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
    const out = leaky.compile(inputOf(built, { model: "fake-fast" }), { writeDir, finalDir: "/final" });
    expect(out.args).toEqual(["--suit-dir", "/final", "ghp_leak"]);
    expect(out.env).toEqual({ TOKEN: { template: "${GH_TOKEN}", refs: [{ kind: "env", name: "GH_TOKEN" }] }, MODE: { literal: "fast" } });
    expect(fs.readFileSync(path.join(writeDir, "suit.json"), "utf8")).toBe(canonicalJson(built.resolved.manifest));
    expect(fs.readFileSync(path.join(writeDir, "skills", "s", "SKILL.md"), "utf8")).toBe("body");
    expect(fs.readFileSync(path.join(writeDir, "model.txt"), "utf8")).toBe("fake-fast");
    expect(leaky.calls.compile).toBe(1);

    const fileLeak = makeFakeAdapter({ leak: { into: "file", token: "ghp_leak" } });
    const dir2 = path.join(home(), "out2");
    fileLeak.compile(inputOf(built), { writeDir: dir2, finalDir: "/final" });
    expect(fs.readFileSync(path.join(dir2, "leak.txt"), "utf8")).toBe("ghp_leak");
    const envLeak = makeFakeAdapter({ leak: { into: "env", token: "ghp_leak" } });
    expect(envLeak.compile(inputOf(built), { writeDir: path.join(home(), "out3"), finalDir: "/f" }).env.LEAK).toEqual({ literal: "ghp_leak" });
  });
});
