import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeNode, fakeDocument } from "./dom.fake";
import { type Grid } from "./grid";
import { Panel, type PanelContent, type PanelHost } from "./panel";

vi.stubGlobal("document", Object.assign(fakeDocument, { body: new FakeNode("BODY") }));
vi.stubGlobal("window", { innerWidth: 1200 });

let loading: boolean;
let aside: FakeNode;
let panel: Panel;
let host: PanelHost;

const grid: Grid = { columns: [], groups: [{ title: "Skills", rows: [{ kind: "skills", name: "x", available: false, cells: {}, inheritedFrom: {} }] }] };
const textOf = (node: FakeNode): string => (node.nodeType === 3 ? node.data : node.childNodes.map(textOf).join(""));
const withClass = (name: string) => aside.all().filter((n) => (n.getAttribute("class") ?? "").split(" ").includes(name));
const tags = (name: string) => aside.all().filter((n) => n.nodeName === name);

beforeEach(() => {
  loading = true;
  Object.assign(window, { innerWidth: 1200 });
  aside = new FakeNode("ASIDE");
  new FakeNode("DIV").append(aside);
  const content: PanelContent = {
    loading: () => loading,
    tabs: () => ["Overview", "Notes"],
    lead: () => [fakeDocument.createElement("p") as never],
    body: () => [fakeDocument.createElement("article") as never],
    fullPage: () => [fakeDocument.createElement("article") as never],
  };
  panel = new Panel({
    aside: aside as never,
    divider: new FakeNode("DIV") as never,
    content: (h) => ((host = h), content),
    drafts: {} as never,
    renamedTo: () => undefined,
    order: () => ({ shown: [], all: [] }),
    changed: () => panel.sync(grid),
    acted: () => {},
    stepped: () => {},
    leave: () => {},
  });
  panel.open({ type: "item", kind: "skills", name: "x" });
});

describe("the panel while its content is loading", () => {
  it("shows one loading shape and no title, tabs or body", () => {
    expect(withClass("skeleton")).toHaveLength(1);
    expect(textOf(aside)).toContain("Loading");
    expect([...tags("H2"), ...tags("ARTICLE")]).toEqual([]);
    expect(withClass("tab")).toEqual([]);
  });

  it("swaps it for everything at once", () => {
    loading = false;
    host.redraw();
    expect(withClass("skeleton")).toEqual([]);
    expect(tags("H2")).toHaveLength(1);
    expect(withClass("tab")).toHaveLength(2);
  });

  it("has the full page's two columns there", () => {
    Object.assign(window, { innerWidth: 600 });
    panel.render();
    expect(withClass("reader")).toHaveLength(1);
    expect(withClass("context")).toHaveLength(1);
    expect(tags("ARTICLE")).toEqual([]);
  });
});
