import { describe, expect, it } from "vitest";
import { buildGrid, type LibraryJson, type ListRow } from "./grid";
import { countItems, inheritedLabel, isSmall, move, placeTip, reviewNotice, rowsByName, SMALL_LIMIT } from "./view";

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
    { kind: "skills", name: "pdf", state: "library", suits: ["base"] },
    { kind: "skills", name: "Atlas", state: "library", suits: ["other"] },
    { kind: "skills", name: "loose", state: "available", suits: [] },
  ],
  mcp: [{ name: "db", suits: [], inLibrary: true, copies: [] }],
};
const suits = [suit("base"), suit("other"), suit("web", { extends: ["base"] })];

describe("library size", () => {
  it("counts every item, new skills included", () => {
    expect(countItems(buildGrid(lib, suits))).toBe(4);
  });

  it("uses the small layout for 1 to SMALL_LIMIT items", () => {
    expect(isSmall(0)).toBe(false);
    expect(isSmall(1)).toBe(true);
    expect(isSmall(SMALL_LIMIT)).toBe(true);
    expect(isSmall(SMALL_LIMIT + 1)).toBe(false);
  });
});

describe("rowsByName", () => {
  it("sorts within each group, ignoring case, either way", () => {
    const grid = buildGrid(lib, suits);
    const names = (descending: boolean) => rowsByName(grid, descending).groups[0]!.rows.map((r) => r.name);
    expect(names(false)).toEqual(["Atlas", "pdf"]);
    expect(names(true)).toEqual(["pdf", "Atlas"]);
    expect(rowsByName(grid, undefined)).toBe(grid);
  });
});

describe("reviewNotice", () => {
  const notice = (list: ListRow[]) => reviewNotice(buildGrid(lib, list).columns);

  it("is absent when every suit is current", () => {
    expect(notice(suits)).toBeUndefined();
  });

  it("names a single suit", () => {
    expect(notice([suit("base", { state: "unreviewed" })])).toEqual({
      label: "base needs review",
      suits: [{ name: "base", why: "not reviewed" }],
    });
  });

  it("says a single suit could not load", () => {
    expect(notice([suit("base", { state: "unavailable" })])!.label).toBe("base could not load");
  });

  it("counts several and lists why", () => {
    expect(notice([suit("a", { state: "drifted" }), suit("b", { state: "unavailable" }), suit("c")])).toEqual({
      label: "2 suits need attention",
      suits: [
        { name: "a", why: "changed since review" },
        { name: "b", why: "could not load" },
      ],
    });
  });
});

describe("inheritedLabel", () => {
  it("names the one suit everything comes from", () => {
    expect(inheritedLabel(buildGrid(lib, suits))).toBe("From base");
  });

  it("stays general with none or several", () => {
    expect(inheritedLabel(buildGrid(lib, [suit("base")]))).toBe("Inherited");
    const two = [suit("base"), suit("other"), suit("web", { extends: ["base"] }), suit("x", { extends: ["other"] })];
    expect(inheritedLabel(buildGrid(lib, two))).toBe("Inherited");
  });
});

describe("move", () => {
  const size = { rows: 3, cols: 4 };

  it("steps one cell per arrow", () => {
    expect(move({ row: 1, col: 1 }, "ArrowUp", size)).toEqual({ row: 0, col: 1 });
    expect(move({ row: 1, col: 1 }, "ArrowDown", size)).toEqual({ row: 2, col: 1 });
    expect(move({ row: 1, col: 1 }, "ArrowLeft", size)).toEqual({ row: 1, col: 0 });
    expect(move({ row: 1, col: 1 }, "ArrowRight", size)).toEqual({ row: 1, col: 2 });
  });

  it("stops at the edges and ignores other keys", () => {
    expect(move({ row: 0, col: 0 }, "ArrowUp", size)).toEqual({ row: 0, col: 0 });
    expect(move({ row: 2, col: 3 }, "ArrowRight", size)).toEqual({ row: 2, col: 3 });
    expect(move({ row: 0, col: 0 }, " ", size)).toBeUndefined();
  });
});

describe("placeTip", () => {
  const view = { width: 800, height: 560 };
  const owner = { left: 20, top: 100, bottom: 139 };

  it("goes under its owner when there is room", () => {
    expect(placeTip(owner, { width: 300, height: 80 }, view)).toEqual({ left: 20, top: 143 });
  });

  it("goes above when only that fits", () => {
    expect(placeTip({ left: 20, top: 500, bottom: 539 }, { width: 300, height: 80 }, view)).toEqual({ left: 20, top: 416 });
  });

  it("stays inside the window when it fits neither way", () => {
    expect(placeTip({ left: 700, top: 260, bottom: 299 }, { width: 520, height: 400 }, view)).toEqual({ left: 272, top: 152 });
    expect(placeTip(owner, { width: 300, height: 700 }, view).top).toBe(8);
  });
});
