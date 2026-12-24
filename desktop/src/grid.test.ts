import { describe, expect, it } from "vitest";
import { buildGrid, filterGrid, type Grid, type LibraryJson, type ListRow } from "./grid";

const suit = (name: string, extra: Partial<ListRow> = {}): ListRow => ({
  name,
  origin: "local",
  review: "current",
  state: "current",
  extends: [],
  readOnly: false,
  ...extra,
});

const lib: LibraryJson = {
  items: [
    { kind: "skills", name: "pdf", description: "Fill PDF forms", state: "library", suits: ["base"] },
    { kind: "skills", name: "web-perf", description: "Core Web Vitals", state: "library", suits: [] },
    { kind: "skills", name: "loose", state: "available", suits: [] },
    { kind: "rules", name: "plain", state: "library", suits: ["child"] },
  ],
  mcp: [{ name: "github", suits: ["base"], inLibrary: true, copies: [] }],
};

const rowOf = (g: Grid, name: string) => g.groups.flatMap((group) => group.rows).find((r) => r.name === name)!;
const names = (g: Grid) => g.groups.flatMap((group) => group.rows.map((r) => r.name));

describe("buildGrid", () => {
  it("marks own and inherited cells", () => {
    const g = buildGrid(lib, [suit("base"), suit("child", { extends: ["base"] })]);
    expect(rowOf(g, "pdf").cells).toEqual({ base: "own", child: "inherited" });
    expect(rowOf(g, "pdf").inheritedFrom).toEqual({ child: "base" });
    expect(rowOf(g, "plain").cells).toEqual({ base: "none", child: "own" });
    expect(rowOf(g, "github").cells).toEqual({ base: "own", child: "inherited" });
    expect(rowOf(g, "github").kind).toBe("mcp");
  });

  it("an own tick wins over an inherited one", () => {
    const both: LibraryJson = { items: [{ kind: "skills", name: "pdf", state: "library", suits: ["base", "child"] }], mcp: [] };
    const row = rowOf(buildGrid(both, [suit("base"), suit("child", { extends: ["base"] })]), "pdf");
    expect(row.cells.child).toBe("own");
    expect(row.inheritedFrom).toEqual({});
  });

  it("names the layer the CLI would: the last one applied, depth-first and base first", () => {
    // child extends [left, right]; left extends root. Applied: root, left, right, child.
    const from = (naming: string[]) =>
      rowOf(
        buildGrid({ items: [{ kind: "skills", name: "x", state: "library", suits: naming }], mcp: [] }, [
          suit("child", { extends: ["left", "right"] }),
          suit("left", { extends: ["root"] }),
          suit("right", { extends: ["root"] }),
          suit("root"),
        ]),
        "x",
      ).inheritedFrom.child;
    expect(from(["root"])).toBe("root");
    expect(from(["root", "left"])).toBe("left");
    expect(from(["left", "right"])).toBe("right");
  });

  it("survives cycles and missing parents", () => {
    const g = buildGrid(lib, [
      suit("base", { extends: ["child", "gone"] }),
      suit("child", { extends: ["base", "child"] }),
    ]);
    expect(rowOf(g, "pdf").cells).toEqual({ base: "own", child: "inherited" });
    expect(rowOf(g, "plain").cells).toEqual({ base: "inherited", child: "own" });
  });

  it("describes columns", () => {
    const g = buildGrid(lib, [
      suit("a"),
      suit("b", { state: "drifted" }),
      suit("c", { state: "unreviewed", readOnly: true }),
      suit("d", { state: "unavailable", extends: ["a"] }),
    ]);
    expect(g.columns).toEqual([
      { name: "a", state: "current", origin: "local", readOnly: false, parents: [] },
      { name: "b", state: "drifted", origin: "local", readOnly: false, parents: [] },
      { name: "c", state: "unreviewed", origin: "local", readOnly: true, parents: [] },
      { name: "d", state: "unavailable", origin: "local", readOnly: false, parents: ["a"] },
    ]);
  });

  it("puts available skills in their own group, after the MCP servers", () => {
    const g = buildGrid(lib, []);
    expect(g.groups.map((group) => group.title)).toEqual(["Skills", "Rules", "MCP servers", "New skills"]);
    expect(g.groups.at(-1)!.rows.map((r) => [r.name, r.available])).toEqual([["loose", true]]);
    expect(rowOf(g, "pdf").available).toBe(false);
  });

  it("builds 150 rows × 12 suits in under 50 ms", () => {
    const suits = Array.from({ length: 12 }, (_, i) => suit(`s${i}`, { extends: i === 0 ? [] : [`s${i - 1}`] }));
    const big: LibraryJson = {
      items: Array.from({ length: 150 }, (_, i) => ({
        kind: "skills" as const,
        name: `item-${i}`,
        state: "library" as const,
        suits: [`s${i % 12}`],
      })),
      mcp: [],
    };
    const start = performance.now();
    const g = buildGrid(big, suits);
    expect(performance.now() - start).toBeLessThan(50);
    expect(names(g)).toHaveLength(150);
    expect(Object.keys(g.groups[0].rows[0].cells)).toHaveLength(12);
  });
});

describe("filterGrid", () => {
  const g = buildGrid(lib, [suit("base")]);
  const q = { text: "", hideUnused: false };

  it("search matches name and description, case-insensitive", () => {
    expect(names(filterGrid(g, { ...q, text: "PERF" }))).toEqual(["web-perf"]);
    expect(names(filterGrid(g, { ...q, text: "  fill pdf " }))).toEqual(["pdf"]);
  });

  it("filters by kind; 'new' means not in the library yet", () => {
    expect(names(filterGrid(g, { ...q, kind: "skills" }))).toEqual(["pdf", "web-perf"]);
    expect(names(filterGrid(g, { ...q, kind: "mcp" }))).toEqual(["github"]);
    expect(names(filterGrid(g, { ...q, kind: "new" }))).toEqual(["loose"]);
    expect(names(filterGrid(g, { ...q, kind: "all" }))).toHaveLength(5);
  });

  it("hideUnused drops rows with no ticks and empty groups, keeping columns", () => {
    const shown = filterGrid(g, { ...q, hideUnused: true });
    expect(names(shown)).toEqual(["pdf", "github"]);
    expect(shown.groups.map((group) => group.title)).toEqual(["Skills", "MCP servers"]);
    expect(shown.columns).toEqual(g.columns);
  });
});
