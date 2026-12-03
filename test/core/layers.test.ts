import { describe, expect, it } from "vitest";
import {
  LayerCycleError,
  parseLayerSpec,
  resolveLayers,
  XMergeConflictError,
  type LayerLoader,
} from "../../src/core/layers.js";
import { hookOccurrenceIds } from "../../src/core/manifest/hooks.js";
import type { ManifestV2 } from "../../src/core/manifest/types.js";
import { hook, perms, stdio, v2 } from "./helpers.js";

const lib: Record<string, Partial<ManifestV2>> = {};
const load: LayerLoader = (n) => {
  if (!lib[n]) throw new Error(`no suit ${n}`);
  return { manifest: v2(n, lib[n]) };
};

describe("layer resolution (plan Task 9)", () => {
  it("parses specs", () => {
    expect(parseLayerSpec("base+neon-db+review")).toEqual(["base", "neon-db", "review"]);
    expect(() => parseLayerSpec("a++b")).toThrow();
  });
  it("expands base-first, dedupes diamonds", () => {
    Object.assign(lib, { base: {}, a: { extends: ["base"] }, b: { extends: ["base"] } });
    expect(resolveLayers(["a", "b"], load).layers).toEqual(["base", "a", "b"]);
  });
  it("names a cycle (Review Focus 4)", () => {
    Object.assign(lib, { c1: { extends: ["c2"] }, c2: { extends: ["c1"] } });
    expect(() => resolveLayers(["c1"], load)).toThrow("extends cycle: c1 → c2 → c1");
  });
  it("dedupes a repeated layer (Review Focus 4)", () => {
    lib.base = {};
    expect(resolveLayers(["base", "base"], load).warnings).toContain("layer 'base' listed twice; used once");
  });
  it("records both layers for a shared skill", () => {
    Object.assign(lib, { s1: { skills: ["s"] }, s2: { skills: ["s"] } });
    const r = resolveLayers(["s1", "s2"], load);
    expect([r.origins["skills:s"], r.alsoIn["skills:s"]]).toEqual(["s2", ["s1"]]);
  });
  it("MCP clash warns, strict throws", () => {
    Object.assign(lib, { m1: { mcp: { gh: stdio("a") } }, m2: { mcp: { gh: stdio("b") } } });
    expect(resolveLayers(["m1", "m2"], load).warnings.join()).toMatch(/gh.*m1.*m2/);
    expect(() => resolveLayers(["m1", "m2"], load, { strict: true })).toThrow(/gh/);
  });
  it("x deep merge and conflict path", () => {
    Object.assign(lib, {
      x1: { x: { codex: { a: { b: 1 } } } },
      x2: { x: { codex: { a: { c: 2 } } } },
      x3: { x: { codex: { a: { b: 2 } } } },
    });
    expect(resolveLayers(["x1", "x2"], load).manifest.x.codex).toEqual({ a: { b: 1, c: 2 } });
    expect(() => resolveLayers(["x1", "x3"], load)).toThrow(expect.objectContaining({ path: "x-codex.a.b" }));
  });
  it("hooks keep per-layer origins and ids; rules append", () => {
    Object.assign(lib, { h1: { hooks: [hook("a")], rules: ["r1"] }, h2: { hooks: [hook("a")], rules: ["r2"] } });
    const r = resolveLayers(["h1", "h2"], load);
    expect(r.hookOrigins.map((o) => o.layer)).toEqual(["h1", "h2"]);
    expect(r.hookOrigins[0].id).not.toBe(r.hookOrigins[1].id);
    expect(r.manifest.rules).toEqual(["r1", "r2"]);
  });
  it("a later inherit: ambient or auto_swap: allow is a widening (Q5)", () => {
    Object.assign(lib, { ex: { auto_swap: "deny" }, wide: { inherit: "ambient", auto_swap: "allow" } });
    const r = resolveLayers(["ex", "wide"], load);
    expect([r.manifest.inherit, r.manifest.auto_swap]).toEqual([undefined, "deny"]);
    expect(r.warnings.filter((w) => /tried to widen/.test(w))).toHaveLength(2);
    expect(resolveLayers(["ex", "wide"], load, { allowPermissionWidening: true }).manifest).toMatchObject({
      inherit: "ambient",
      auto_swap: "allow",
    });
    expect(() => resolveLayers(["ex", "wide"], load, { strict: true })).toThrow(/widen/);
  });
  it("per-scope deny survives; strict turns the widening warning into an error", () => {
    Object.assign(lib, { d: { permissions: perms({ network: "deny" }) }, w: { permissions: perms({ network: "allow" }) } });
    expect(resolveLayers(["d", "w"], load).manifest.permissions.network?.mcp).toBe("deny");
    expect(() => resolveLayers(["d", "w"], load, { strict: true })).toThrow(/widen/);
  });
});

describe("layer resolution: rulings and edges", () => {
  it("uses supplied hook ids verbatim and computes them only when absent (C11)", () => {
    const hooks = [hook("a"), hook("b")];
    const loader: LayerLoader = (n) =>
      n === "given" ? { manifest: v2(n, { hooks }), hookIds: ["id-one", "id-two"] } : { manifest: v2(n, { hooks }) };
    const r = resolveLayers(["given", "computed"], loader);
    expect(r.hookOrigins).toEqual([
      { layer: "given", id: "id-one" },
      { layer: "given", id: "id-two" },
      ...hookOccurrenceIds("computed", hooks).map((id) => ({ layer: "computed", id })),
    ]);
    expect(r.manifest.hooks).toHaveLength(4);
  });
  it("refuses supplied hook ids whose length differs from the hooks (C11)", () => {
    const loader: LayerLoader = (n) => ({ manifest: v2(n, { hooks: [hook("a")] }), hookIds: [] });
    expect(() => resolveLayers(["h"], loader)).toThrow(/hookIds/);
  });
  it("names the resolved suit after its layers and clears extends", () => {
    Object.assign(lib, { base: {}, a: { extends: ["base"], description: "A" } });
    const r = resolveLayers(["a"], load);
    expect([r.id, r.manifest.name, r.manifest.extends, r.manifest.description]).toEqual(["base+a", "base+a", [], "A"]);
  });
  it("reports a cycle as LayerCycleError with the cycle path", () => {
    Object.assign(lib, { k1: { extends: ["k2"] }, k2: { extends: ["k3"] }, k3: { extends: ["k2"] } });
    let err: unknown;
    try {
      resolveLayers(["k1"], load);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LayerCycleError);
    expect((err as LayerCycleError).cycle).toEqual(["k2", "k3", "k2"]);
  });
  it("refuses bad specs and an empty layer list", () => {
    expect(() => parseLayerSpec("")).toThrow();
    expect(() => parseLayerSpec("a+")).toThrow();
    expect(() => parseLayerSpec("a+b/c")).toThrow();
    expect(() => resolveLayers([], load)).toThrow(/no layers/);
  });
  it("moves a repeated rule to its later position; unions tags", () => {
    Object.assign(lib, { ra: { rules: ["r1", "r2"], tags: ["t1"] }, rb: { rules: ["r1"], tags: ["t1", "t2"] } });
    const r = resolveLayers(["ra", "rb"], load);
    expect([r.manifest.rules, r.manifest.tags, r.origins["rules:r1"], r.alsoIn["rules:r1"]]).toEqual([
      ["r2", "r1"],
      ["t1", "t2"],
      "rb",
      ["ra"],
    ]);
  });
  it("an identical MCP entry in two layers does not warn", () => {
    Object.assign(lib, { e1: { mcp: { gh: stdio("a") } }, e2: { mcp: { gh: stdio("a") } } });
    const r = resolveLayers(["e1", "e2"], load);
    expect([r.warnings, r.origins["mcp:gh"], r.alsoIn["mcp:gh"]]).toEqual([[], "e2", ["e1"]]);
  });
  it("a differing model, gateway or control_server clash warns, strict throws; description does not warn", () => {
    Object.assign(lib, {
      g1: { model: { tier: "fast" }, gateway: true, control_server: false, description: "one" },
      g2: { model: { single: "m" }, gateway: false, control_server: true, description: "two" },
    });
    const r = resolveLayers(["g1", "g2"], load);
    expect(r.manifest).toMatchObject({ model: { single: "m" }, gateway: false, control_server: true, description: "two" });
    expect(r.warnings).toHaveLength(3);
    expect(r.warnings.join("\n")).toMatch(/model.*g1.*g2/);
    expect(r.warnings.join("\n")).not.toMatch(/description/);
    expect(() => resolveLayers(["g1", "g2"], load, { strict: true })).toThrow(/model/);
  });
  it("a later layer may narrow inherit/auto_swap, and an omitted field keeps the earlier value", () => {
    Object.assign(lib, { amb: { inherit: "ambient", auto_swap: "allow" }, nar: { auto_swap: "deny" }, none: {} });
    const narrowed = resolveLayers(["amb", "nar"], load);
    expect([narrowed.manifest.inherit, narrowed.manifest.auto_swap, narrowed.warnings]).toEqual(["ambient", "deny", []]);
    const kept = resolveLayers(["amb", "none"], load);
    expect([kept.manifest.inherit, kept.manifest.auto_swap]).toEqual(["ambient", "allow"]);
  });
  it("a widening warning names the layer, the field and the kept value", () => {
    Object.assign(lib, { plain: {}, amb2: { inherit: "ambient" } });
    expect(resolveLayers(["plain", "amb2"], load).warnings).toEqual([
      "amb2 tried to widen inherit from exclusive to ambient; kept exclusive (pass --allow-permission-widening)",
    ]);
  });
  it("x conflict on a differing list throws; equal values are fine", () => {
    Object.assign(lib, {
      l1: { x: { claude: { list: [1, 2], same: "s" } } },
      l2: { x: { claude: { list: [1, 2], same: "s" } } },
      l3: { x: { claude: { list: [1, 3] } } },
    });
    expect(resolveLayers(["l1", "l2"], load).manifest.x.claude).toEqual({ list: [1, 2], same: "s" });
    let err: unknown;
    try {
      resolveLayers(["l1", "l3"], load);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(XMergeConflictError);
    expect((err as XMergeConflictError).path).toBe("x-claude.list");
  });
  it("a nested __proto__ key in an x block cannot pollute Object.prototype", () => {
    const evil = JSON.parse('{"a":{"__proto__":{"polluted":true}},"__proto__":{"polluted2":true}}') as Record<
      string,
      unknown
    >;
    Object.assign(lib, { p1: { x: { codex: evil } }, p2: { x: { codex: { a: { b: 1 } } } } });
    const r = resolveLayers(["p1", "p2"], load);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted2).toBeUndefined();
    const merged = r.manifest.x.codex as Record<string, Record<string, unknown>>;
    expect(Object.getPrototypeOf(merged)).toBeNull();
    expect(Object.getPrototypeOf(merged.a)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(merged.a, "__proto__")).toBe(true);
    expect(merged.a.b).toBe(1);
  });
  it("strict refuses a repeated layer (Review Focus 4)", () => {
    lib.base = {};
    expect(() => resolveLayers(["base", "base"], load, { strict: true })).toThrow("layer 'base' listed twice; used once");
  });
  it("a skill name that differs only by case is the same key across layers", () => {
    Object.assign(lib, { cs1: { skills: ["Foo"] }, cs2: { skills: ["foo"] } });
    const r = resolveLayers(["cs1", "cs2"], load);
    expect([r.manifest.skills, r.origins["skills:Foo"], r.alsoIn["skills:Foo"], r.origins["skills:foo"]]).toEqual([
      ["Foo"],
      "cs2",
      ["cs1"],
      undefined,
    ]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/'foo'.*cs2.*'Foo'.*cs1/);
    expect(() => resolveLayers(["cs1", "cs2"], load, { strict: true })).toThrow(/'foo'.*'Foo'/);
  });
  it("an MCP server name that differs only by case is the same key across layers", () => {
    Object.assign(lib, { cm1: { mcp: { GH: stdio("a") } }, cm2: { mcp: { gh: stdio("a") } } });
    const r = resolveLayers(["cm1", "cm2"], load);
    expect([Object.keys(r.manifest.mcp), r.origins["mcp:GH"], r.alsoIn["mcp:GH"], r.origins["mcp:gh"]]).toEqual([
      ["GH"],
      "cm2",
      ["cm1"],
      undefined,
    ]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/'gh'.*cm2.*'GH'.*cm1/);
    expect(() => resolveLayers(["cm1", "cm2"], load, { strict: true })).toThrow(/'gh'.*'GH'/);
  });
  it("a rule that differs only by case moves to its later position under its first spelling", () => {
    Object.assign(lib, { cr1: { rules: ["Style", "other"] }, cr2: { rules: ["style"] } });
    const r = resolveLayers(["cr1", "cr2"], load);
    expect([r.manifest.rules, r.origins["rules:Style"], r.alsoIn["rules:Style"]]).toEqual([["other", "Style"], "cr2", ["cr1"]]);
  });
  it("does not mutate the loaded manifests", () => {
    const m1 = v2("n1", { skills: ["s"], x: { codex: { a: { b: 1 } } } });
    const m2 = v2("n2", { skills: ["s", "t"], x: { codex: { a: { c: 2 } } } });
    const before = JSON.stringify([m1, m2]);
    resolveLayers(["n1", "n2"], (n) => ({ manifest: n === "n1" ? m1 : m2 }));
    expect(JSON.stringify([m1, m2])).toBe(before);
  });
});
