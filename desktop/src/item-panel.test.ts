import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "./actions";
import { suit } from "./api";
import { fakeDocument, type FakeNode } from "./dom.fake";
import { buildGrid, type Grid } from "./grid";
import { itemContent, type InfoJson, type ItemDeps } from "./item-panel";
import { type PanelContent, type PanelHost, type PanelView } from "./panel";
import { type Selection } from "./panel-state";

vi.mock("./api", () => ({ suit: vi.fn() }));
vi.stubGlobal("document", fakeDocument);

let log: string[];
let infos: Record<string, Partial<InfoJson>>;
let failures: Map<string, string>;
let holding: Record<string, string[]>;

const info = (ref: string): InfoJson => {
  const [kind, name] = ref.split(":") as [InfoJson["kind"], string];
  return { state: "ok", kind, name, where: "library", files: [], moreFiles: 0, suits: [], notes: "", ...infos[ref] };
};

beforeEach(() => {
  vi.useFakeTimers();
  log = [];
  infos = {};
  failures = new Map();
  holding = { web: [] };
  vi.mocked(suit).mockImplementation(async (args, input) => {
    log.push(input === undefined ? args.join(" ") : `${args.join(" ")} <${input}`);
    const failure = failures.get(args[0]!);
    if (failure !== undefined) throw new Error(failure);
    if (args[0] === "info") return info(args[1]!);
    if (args[0] === "library") {
      const items = ["x", "y"].map((name) => ({ kind: "skills", name, state: "library", suits: holding.web!.includes(name) ? ["web"] : [] }));
      return { items, mcp: [{ name: "db", suits: [] }] };
    }
    if (args[0] === "list") return { suits: [{ name: "web", origin: "local", review: "reviewed", state: "current", extends: [], readOnly: false }] };
    return { state: "ok" };
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

interface Open {
  content: PanelContent;
  host: PanelHost;
  view(tab?: string, full?: boolean): FakeNode[];
  gone(): void;
  tabs: string[];
  opened: Selection[];
}

const links: string[] = [];
let answer = true;

async function setup() {
  const ledger: Ledger = new Ledger({ changed: () => {}, status: (k, t) => log.push(`${k}: ${t}`), chooseDonor: async () => undefined, confirmForget: async () => true, unsaved: () => {} });
  await ledger.reload();
  const deps: ItemDeps = {
    read: (ref) => ledger.read(["info", ref]) as Promise<InfoJson>,
    remove: (ref) => ledger.removeItem(ref),
    confirmRemove: async () => answer,
    openLink: (url) => links.push(url),
  };
  const open = async (kind: "skills" | "mcp", name: string, stillWanted = true): Promise<Open> => {
    let wanted = stillWanted;
    const tabs: string[] = [];
    const opened: Selection[] = [];
    let content: PanelContent;
    const host: PanelHost = {
      selection: { type: "item", kind, name },
      drafts: ledger,
      wanted: () => wanted,
      redraw: () => {},
      showTab: (t) => void tabs.push(t),
      open: (to) => void opened.push(to),
    };
    content = itemContent(deps)(host);
    const view = (tab = "Overview", full = false): FakeNode[] => {
      const v: PanelView = { tab, full, grid: ledger.grid()! as Grid };
      const nodes = full ? content.fullPage!(v) : [...content.lead!(v), ...content.body(v)];
      return nodes as unknown as FakeNode[];
    };
    await settle();
    return { content, host, view, tabs, opened, gone: () => (wanted = false) };
  };
  return { ledger, open };
}

const all = (nodes: FakeNode[]) => nodes.flatMap((n) => [n, ...n.all()]).filter((n) => n.nodeType === 1);
const textOf = (node: FakeNode): string => (node.nodeType === 3 ? node.data : node.childNodes.map(textOf).join(""));
const text = (nodes: FakeNode[]) => nodes.map(textOf).join(" ");
const find = (nodes: FakeNode[], action: string) => all(nodes).find((n) => n.getAttribute("data-action") === action);
const area = (nodes: FakeNode[]) => all(nodes).find((n) => n.nodeName === "TEXTAREA")!;
const event = (type: string, target: FakeNode, extra: object = {}) => ({ type, target, preventDefault: () => {}, ...extra }) as unknown as Event;
function type(o: Open, value: string): void {
  const field = Object.assign(area(o.view("Notes")), { value });
  o.content.on!(event("input", field));
}
const written = () => log.filter((l) => l.startsWith("note "));

describe("the item content", () => {
  it("has the tabs of a file item and of a server", async () => {
    const { open } = await setup();
    expect((await open("skills", "x")).content.tabs!(false)).toEqual(["Overview", "Content", "Notes"]);
    expect((await open("mcp", "db")).content.tabs!(false)).toEqual(["Overview", "Connection", "Notes"]);
  });

  it("writes a note a second after typing stops", async () => {
    const { open } = await setup();
    const o = await open("skills", "x");
    type(o, "one");
    await vi.advanceTimersByTimeAsync(900);
    type(o, "two");
    await vi.advanceTimersByTimeAsync(900);
    expect(written()).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(written()).toEqual(["note skills:x <two"]);
    // Kept, though the read before it is old.
    expect(textOf(area(o.view("Notes")))).toBe("two");
  });

  it("writes a note typed just before a quit", async () => {
    const { ledger, open } = await setup();
    const o = await open("skills", "x");
    type(o, "bye");
    o.content.onLeave!();
    await expect(ledger.close()).resolves.toBe(true);
    expect(written()).toEqual(["note skills:x <bye"]);
  });

  it("writes a note when another item is opened, and shows it on return", async () => {
    const { open } = await setup();
    const o = await open("skills", "x");
    type(o, "mine");
    o.gone();
    o.content.onLeave!();
    const other = await open("skills", "y");
    expect(written()).toEqual(["note skills:x <mine"]);
    expect(textOf(area(other.view("Notes")))).toBe("");
    await vi.advanceTimersByTimeAsync(2000);
    expect(written()).toHaveLength(1);
    // The next read is queued behind the write, so it is not older than it.
    infos["skills:x"] = { notes: "mine" };
    expect(textOf(area((await open("skills", "x")).view("Notes")))).toBe("mine");
  });

  it("keeps the text of a note that was not saved, and says so", async () => {
    const { open } = await setup();
    failures.set("note", "a note is at most 64 KiB");
    const o = await open("skills", "x");
    type(o, "long");
    await vi.advanceTimersByTimeAsync(1100);
    expect(log).toContain("error: Not saved: a note is at most 64 KiB");
    expect(textOf(area(o.view("Notes")))).toBe("long");
    expect(text(o.view("Notes"))).toContain("Not saved");
    expect(textOf(area((await open("skills", "x")).view("Notes")))).toBe("long");
  });

  it("drops an answer that is no longer wanted", async () => {
    const { open } = await setup();
    infos["skills:x"] = { description: "late answer" };
    const o = await open("skills", "x", false);
    expect(text(o.view())).not.toContain("late answer");
    expect(text(o.view())).toContain("Loading");
  });

  it("lists the suits and keeps Delete off, with the reason, while one has the item", async () => {
    const { open } = await setup();
    infos["skills:x"] = { suits: [{ name: "web" }, { name: "sub", from: "web" }] };
    const o = await open("skills", "x");
    const nodes = o.view();
    expect(text(nodes)).toContain("From web");
    const button = find(nodes, "delete-item")!;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(text(nodes)).toContain("web, sub");
    o.content.on!(event("click", button));
    await settle();
    expect(log.filter((l) => l.startsWith("library remove"))).toEqual([]);
    o.content.on!(event("click", find(nodes, "open-suit")!));
    expect(o.opened).toEqual([{ type: "suit", name: "web" }]);
  });

  it("reads again when the item's cells change", async () => {
    const { ledger, open } = await setup();
    const o = await open("skills", "x");
    o.view();
    holding.web = ["x"];
    await ledger.reload();
    infos["skills:x"] = { suits: [{ name: "web" }] };
    o.view();
    await settle();
    expect(find(o.view(), "delete-item")!.getAttribute("aria-disabled")).toBe("true");
  });

  it("deletes after asking, with the note written first and no draft left", async () => {
    const { ledger, open } = await setup();
    const o = await open("skills", "x");
    answer = false;
    o.content.on!(event("click", find(o.view(), "delete-item")!));
    await settle();
    expect(log.filter((l) => l.startsWith("library remove"))).toEqual([]);
    answer = true;
    type(o, "keep me");
    o.content.on!(event("click", find(o.view(), "delete-item")!));
    await settle();
    expect(log.filter((l) => /^(note|library remove)/.test(l))).toEqual(["note skills:x <keep me", "library remove skills:x"]);
    expect(ledger.draft(["note", "skills:x"])).toBeUndefined();
  });

  it("shows a server's command and the names of its settings, and which copies differ", async () => {
    const { open } = await setup();
    infos["mcp:db"] = { mcp: { transport: "stdio", command: "db", args: ["serve", "a b"], envNames: ["DB_KEY"], headerNames: [], differsIn: ["web"] } };
    const o = await open("mcp", "db");
    for (const tab of ["Overview", "Connection"]) {
      const shown = text(o.view(tab));
      expect(shown).toContain('db serve "a b"');
      expect(shown).toContain("DB_KEY");
      expect(shown).toContain("The copy in web differs");
    }
  });

  it("opens a link in the text only on a click or Enter", async () => {
    const { open } = await setup();
    infos["skills:x"] = { text: { path: "SKILL.md", content: "[d](https://e.com/) <b>x</b>", truncated: true } };
    const o = await open("skills", "x");
    for (const full of [false, true]) {
      const nodes = o.view("Content", full);
      expect(text(nodes)).toContain("<b>x</b>");
      expect(text(nodes)).toContain("256 KiB");
      expect(links).toEqual([]);
    }
    const link = find(o.view("Content"), "open-link")!;
    o.content.on!(event("click", link));
    o.content.on!(event("keydown", link, { key: "Enter" }));
    expect(links).toEqual(["https://e.com/", "https://e.com/"]);
  });

  it("says so when the item cannot be read", async () => {
    const { open } = await setup();
    failures.set("info", "there is no skills:x");
    const o = await open("skills", "x");
    expect(text(o.view())).toContain("there is no skills:x");
    expect(area(o.view("Notes"))).toBeUndefined();
  });
});
