import { describe, expect, it } from "vitest";
import { type Grid, type Kind } from "./grid";
import { isNarrow, itemOrder, maxWidth, neighbours, PanelState, panelWidth, savedWidth, suitOrder, type Selection } from "./panel-state";

const item = (name: string, kind: Kind = "skills"): Selection => ({ type: "item", kind, name });
const suit = (name: string): Selection => ({ type: "suit", name });

function grid(suits: string[], groups: Record<string, [Kind, string][]>): Grid {
  return {
    columns: suits.map((name) => ({ name, state: "current", origin: "local", readOnly: false, parents: [] })),
    groups: Object.entries(groups).map(([title, rows]) => ({
      title,
      rows: rows.map(([kind, name]) => ({ kind, name, available: false, cells: {}, inheritedFrom: {} })),
    })),
  };
}

const sample = grid(["loom", "folio"], { Skills: [["skills", "a"], ["skills", "b"]], Commands: [["commands", "c"]] });

describe("what is open", () => {
  it("opens, and a new selection makes older answers unwanted", () => {
    const state = new PanelState();
    expect(state.open(item("a"))).toBe(true);
    const first = state.token;
    expect(state.wanted(first)).toBe(true);
    state.open(item("b"));
    expect(state.wanted(first)).toBe(false);
    expect(state.selection).toEqual(item("b"));
  });

  it("opening what is open changes nothing", () => {
    const state = new PanelState();
    state.open(item("a"));
    state.showTab("Notes");
    const token = state.token;
    expect(state.open(item("a"))).toBe(false);
    expect(state.tab).toBe("Notes");
    expect(state.token).toBe(token);
  });

  it("tells an item from a suit, and kinds apart, with one name", () => {
    const state = new PanelState();
    state.open(item("a"));
    expect(state.open(suit("a"))).toBe(true);
    expect(state.open(item("a", "commands"))).toBe(true);
  });

  it("starts each selection on the first tab, and keeps the full page across them", () => {
    const state = new PanelState();
    state.open(item("a"));
    state.showTab("Notes");
    state.full = true;
    state.open(item("b"));
    expect(state.tab).toBeUndefined();
    expect(state.full).toBe(true);
  });

  it("closed, it wants no answer and opens docked again", () => {
    const state = new PanelState();
    state.open(item("a"));
    state.full = true;
    const token = state.token;
    state.close();
    expect(state.wanted(token)).toBe(false);
    expect(state.selection).toBeUndefined();
    state.open(item("a"));
    expect(state.full).toBe(false);
    expect(state.wanted(token)).toBe(false);
  });

  it("Esc goes from the full page to docked, then closes", () => {
    const state = new PanelState();
    state.open(item("a"));
    state.full = true;
    state.escape(false);
    expect([state.full, state.selection]).toEqual([false, item("a")]);
    state.escape(false);
    expect(state.selection).toBeUndefined();
  });

  it("Esc closes at once where there is no room to dock", () => {
    const state = new PanelState();
    state.open(item("a"));
    state.full = true;
    state.escape(true);
    expect(state.selection).toBeUndefined();
  });
});

describe("previous and next", () => {
  it("follows the rows as shown, without closed groups", () => {
    expect(itemOrder(sample, new Set(), false)).toEqual([item("a"), item("b"), item("c", "commands")]);
    expect(itemOrder(sample, new Set(["Skills"]), false)).toEqual([item("c", "commands")]);
    // A small library has no groups to close.
    expect(itemOrder(sample, new Set(["Skills"]), true)).toHaveLength(3);
    expect(suitOrder(sample)).toEqual([suit("loom"), suit("folio")]);
  });

  it("stops at both ends", () => {
    const all = itemOrder(sample, new Set(), false);
    expect(neighbours(item("a"), all, all)).toEqual({ previous: undefined, next: item("b") });
    expect(neighbours(item("c", "commands"), all, all)).toEqual({ previous: item("b"), next: undefined });
  });

  it("uses the whole library when the selection is filtered out of view", () => {
    const all = itemOrder(sample, new Set(), false);
    expect(neighbours(item("b"), [item("a")], all)).toEqual({ previous: item("a"), next: item("c", "commands") });
  });
});

describe("after a read", () => {
  it("stays with what is still there", () => {
    const state = new PanelState();
    state.open(item("b"));
    const token = state.token;
    expect(state.reconcile(sample)).toBe("same");
    expect(state.token).toBe(token);
  });

  it("closes when the item or the suit is gone", () => {
    const state = new PanelState();
    state.open(item("gone"));
    expect(state.reconcile(sample)).toBe("closed");
    expect(state.selection).toBeUndefined();
    state.open(suit("gone"));
    expect(state.reconcile(sample)).toBe("closed");
    state.open(item("a", "rules"));
    expect(state.reconcile(sample)).toBe("closed");
    expect(state.reconcile(sample)).toBe("same");
  });

  it("follows a rename as the same selection", () => {
    const state = new PanelState();
    state.open(suit("loom"));
    state.full = true;
    state.showTab("Items");
    const token = state.token;
    const renamed = (name: string) => (name === "loom" ? "weave" : undefined);
    // Written, but not read back yet: the old grid stays.
    expect(state.reconcile(sample, renamed)).toBe("same");
    expect(state.reconcile(grid(["weave", "folio"], {}), renamed)).toBe("followed");
    expect(state.selection).toEqual(suit("weave"));
    expect([state.full, state.tab]).toEqual([true, "Items"]);
    expect(state.wanted(token)).toBe(true);
  });

  it("closes a suit that went without a rename, or whose new name went too", () => {
    const state = new PanelState();
    state.open(suit("loom"));
    expect(state.reconcile(grid(["weave"], {}))).toBe("closed");
    state.open(suit("loom"));
    expect(state.reconcile(grid(["folio"], {}), () => "weave")).toBe("closed");
  });
});

describe("width", () => {
  it("is 396, or 324 in a narrow window, until the owner sets one", () => {
    expect(panelWidth(undefined, 1200)).toBe(396);
    expect(panelWidth(undefined, 800)).toBe(324);
    expect(panelWidth(500, 800)).toBe(394);
  });

  it("leaves the table its room", () => {
    expect(maxWidth(1200)).toBe(610);
    expect(maxWidth(800)).toBe(394);
    expect(panelWidth(2000, 1200)).toBe(610);
    expect(panelWidth(10, 1200)).toBe(300);
  });

  it("has no room to dock under 706 px", () => {
    expect(isNarrow(706)).toBe(false);
    expect(isNarrow(705)).toBe(true);
  });

  it("reads back only a number", () => {
    expect(savedWidth("420")).toBe(420);
    expect(savedWidth(null)).toBeUndefined();
    expect(savedWidth("wide")).toBeUndefined();
    expect(savedWidth("")).toBeUndefined();
  });
});
