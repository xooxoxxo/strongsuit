import { beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "./actions";
import { suit } from "./api";
import { changes, FakeNode, fakeDocument } from "./dom.fake";
import { type ListRow } from "./grid";
import { focusKey, renderGrid, setTabStop, type View } from "./render";

vi.mock("./api", () => ({ suit: vi.fn() }));
vi.stubGlobal("document", fakeDocument);

const row = (name: string, over: Partial<ListRow> = {}): ListRow => ({
  name,
  origin: "local",
  review: "reviewed",
  state: "current",
  extends: [],
  readOnly: false,
  ...over,
});

let own: Record<string, string[]>;
let fail: boolean;

beforeEach(() => {
  own = { base: [], solo: [], web: [] };
  fail = false;
  changes.length = 0;
  fakeDocument.activeElement = null;
  vi.mocked(suit).mockImplementation(async ([command, name, flag, ref]) => {
    if (command === "library") {
      const naming = (r: string) => Object.keys(own).filter((s) => own[s]!.includes(r));
      return { items: ["a", "b", "c"].map((n) => ({ kind: "skills", name: n, state: "library", suits: naming(`skills:${n}`) })), mcp: [] };
    }
    if (command === "list") return { suits: [row("base"), row("solo"), row("web", { extends: ["base"] })] };
    if (fail) throw new Error("no");
    own[name!] = flag === "--add" ? [...own[name!]!, ref!] : own[name!]!.filter((r) => r !== ref);
    return {};
  });
});

const view: View = { small: false, closed: new Set(), descending: undefined, empty: undefined };

async function drawn() {
  const scroller = new FakeNode("MAIN");
  const draw = () => renderGrid(scroller as never, ledger.grid()!, view, undefined);
  const ledger: Ledger = new Ledger({ changed: draw, status: () => {}, chooseDonor: async () => undefined, chooseSettings: async () => undefined, unsaved: () => {} });
  await ledger.reload();
  changes.length = 0;
  return { ledger, scroller };
}

const cell = (root: FakeNode, suitName: string, name: string) =>
  root.all().find((n) => n.getAttribute("data-suit") === suitName && n.getAttribute("data-name") === name && n.getAttribute("data-action") === "cell")!;

/** The nodes that were on the page (`before`, with the scroller) and changed outside these subtrees. */
const outside = (before: FakeNode[], scroller: FakeNode, cells: FakeNode[]) => {
  const page = new Set([scroller, ...before, ...before.flatMap((n) => n.childNodes)]);
  return changes.filter((n) => page.has(n) && !cells.some((c) => c.contains(n)));
};
/** The elements of `before` that left the grid from outside these subtrees. */
const lost = (before: FakeNode[], root: FakeNode, cells: FakeNode[]) => before.filter((n) => !root.contains(n) && !cells.some((c) => c.contains(n)));

describe("a redraw keeps what did not change", () => {
  it("through a tick and the read after it, touching only its cells", async () => {
    const { ledger, scroller } = await drawn();
    const before = scroller.all();
    const affected = [cell(scroller, "base", "a"), cell(scroller, "web", "a")];
    await ledger.click("base", "skills", "a");
    expect(cell(scroller, "base", "a").getAttribute("data-state")).toBe("own");
    expect(cell(scroller, "web", "a").getAttribute("data-state")).toBe("inherited");
    expect(outside(before, scroller, affected)).toEqual([]);
    expect(lost(before, scroller, affected)).toEqual([]);
  });

  it("through a failed tick", async () => {
    const { ledger, scroller } = await drawn();
    const before = scroller.all();
    const affected = [cell(scroller, "solo", "b")];
    fail = true;
    await ledger.click("solo", "skills", "b");
    expect(cell(scroller, "solo", "b").getAttribute("data-state")).toBe("none");
    expect(outside(before, scroller, affected)).toEqual([]);
    expect(lost(before, scroller, affected)).toEqual([]);
  });

  it("through a reload that found nothing new", async () => {
    const { ledger, scroller } = await drawn();
    const before = scroller.all();
    await ledger.reload();
    expect(outside(before, scroller, [])).toEqual([]);
  });

  it("through a reload that found a tick made elsewhere", async () => {
    const { ledger, scroller } = await drawn();
    const before = scroller.all();
    const affected = [cell(scroller, "solo", "c")];
    own.solo = ["skills:c"];
    await ledger.reload();
    expect(cell(scroller, "solo", "c").getAttribute("data-state")).toBe("own");
    expect(outside(before, scroller, affected)).toEqual([]);
  });

  it("keeps the other rows when one goes and when they are reordered", async () => {
    const { ledger, scroller } = await drawn();
    const [a, b, c] = ["a", "b", "c"].map((n) => cell(scroller, "solo", n));
    const grid = ledger.grid()!;
    const rows = grid.groups[0]!.rows;
    renderGrid(scroller as never, { ...grid, groups: [{ title: "Skills", rows: [rows[2]!, rows[0]!] }] }, view, undefined);
    expect(scroller.contains(b!)).toBe(false);
    expect(cell(scroller, "solo", "a")).toBe(a);
    expect(cell(scroller, "solo", "c")).toBe(c);
    const names = scroller.all().filter((n) => n.getAttribute("data-action") === "item").map((n) => n.getAttribute("data-name"));
    expect(names).toEqual(["c", "a"]);
  });

  it("moves the tab stop by writing only the two cells it moves between", async () => {
    const { scroller } = await drawn();
    const before = scroller.all();
    const to = cell(scroller, "solo", "b");
    const from = before.find((n) => n.getAttribute("tabindex") === "0")!;
    setTabStop(scroller as never, focusKey(to as never));
    expect(to.getAttribute("tabindex")).toBe("0");
    expect(outside(before, scroller, [from, to])).toEqual([]);
  });

  it("gives focus back to a row that the redraw moves", async () => {
    const { ledger, scroller } = await drawn();
    const button = cell(scroller, "solo", "c");
    button.focus();
    const grid = ledger.grid()!;
    const rows = grid.groups[0]!.rows;
    renderGrid(scroller as never, { ...grid, groups: [{ title: "Skills", rows: [rows[2]!, rows[0]!, rows[1]!] }] }, view, undefined);
    expect(fakeDocument.activeElement).toBe(button);
  });

  it("keeps focus on the same node", async () => {
    const { ledger, scroller } = await drawn();
    const button = cell(scroller, "solo", "a");
    button.focus();
    await ledger.click("solo", "skills", "a");
    expect(fakeDocument.activeElement).toBe(button);
    expect(cell(scroller, "solo", "a")).toBe(button);
  });
});

describe("what the panel has open", () => {
  const draw = async (picked?: View["picked"]) => {
    const ledger = new Ledger({ changed: () => {}, status: () => {}, chooseDonor: async () => undefined, chooseSettings: async () => undefined, unsaved: () => {} });
    await ledger.reload();
    const scroller = new FakeNode("MAIN");
    renderGrid(scroller as unknown as HTMLElement, ledger.grid()!, { small: false, closed: new Set(), descending: undefined, empty: undefined, picked }, undefined);
    return scroller;
  };
  const marked = (root: FakeNode) => root.querySelectorAll("[aria-current]").map((n) => n.getAttribute("data-name") ?? n.getAttribute("data-suit"));

  it("makes a suit's name a button of its own", async () => {
    const names = (await draw()).querySelectorAll("[data-action]").filter((n) => n.getAttribute("data-action") === "suit");
    expect(names.map((n) => [n.nodeName, n.getAttribute("data-suit")])).toEqual([["BUTTON", "base"], ["BUTTON", "solo"], ["BUTTON", "web"]]);
  });

  it("marks the item or the suit that is open, and no other", async () => {
    expect(marked(await draw())).toEqual([]);
    expect(marked(await draw({ type: "item", kind: "skills", name: "b" }))).toEqual(["b"]);
    expect(marked(await draw({ type: "suit", name: "web" }))).toEqual(["web"]);
  });
});
