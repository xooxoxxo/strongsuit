import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "./actions";
import { suit } from "./api";
import { FakeNode, fakeDocument } from "./dom.fake";
import { buildGrid, type Grid, type Kind } from "./grid";
import { itemContent, type InfoJson, type ItemDeps } from "./item-panel";
import { patchChildren } from "./patch";
import { type PanelContent, type PanelHost, type PanelView } from "./panel";
import { type Selection } from "./panel-state";
import { type UsageNow } from "./usage";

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
  onChange = () => {};
  links.length = 0;
  used = {};
  log = [];
  infos = {};
  failures = new Map();
  holding = { web: [] };
  vi.mocked(suit).mockImplementation(async (args, input) => {
    log.push(input === undefined ? args.join(" ") : `${args.join(" ")} <${input}`);
    const failure = failures.get(args[0]!);
    if (failure !== undefined) throw new Error(failure);
    if (args[0] === "info") {
      const ref = args[1]!;
      const has = holding.web!.includes(ref.split(":")[1]!);
      return { ...info(ref), ...(has ? { suits: [{ name: "web" }] } : {}) };
    }
    if (args[0] === "edit") holding.web = args[2] === "--add" ? [args[3]!.split(":")[1]!] : [];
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
let used: Record<string, UsageNow>;
/** Draws as the panel would, when a test wants the order of a real draw. */
let onChange: () => void = () => {};
let answer = true;

async function setup() {
  const ledger: Ledger = new Ledger({ changed: () => onChange(), status: (k, t) => log.push(`${k}: ${t}`), chooseDonor: async () => undefined, chooseSettings: async () => undefined, unsaved: () => {} });
  await ledger.reload();
  const deps: ItemDeps = {
    read: (ref) => ledger.read(["info", ref]) as Promise<InfoJson>,
    remove: (ref) => ledger.removeItem(ref),
    confirmRemove: async () => answer,
    openLink: (url) => links.push(url),
    usage: (kind, name) => used[`${kind}:${name}`] ?? { item: undefined, counted: true, counting: undefined },
  };
  const open = async (kind: Kind, name: string, stillWanted = true): Promise<Open> => {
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
    expect(o.content.loading!({ tab: "Overview", full: false, grid: { columns: [], groups: [] } })).toBe(true);
  });

  it("is loading until there is an answer or a failure", async () => {
    const { ledger, open } = await setup();
    const view = () => ({ tab: "Overview", full: false, grid: ledger.grid()! as Grid });
    expect((await open("skills", "x", false)).content.loading!(view())).toBe(true);
    expect((await open("skills", "x")).content.loading!(view())).toBe(false);
    failures.set("info", "there is no skills:y");
    expect((await open("skills", "y")).content.loading!(view())).toBe(false);
  });

  it("reads again when a tick lands while it is still loading", async () => {
    const { ledger, open } = await setup();
    const o = await open("skills", "x", false);
    const view = () => ({ tab: "Overview", full: false, grid: ledger.grid()! as Grid });
    o.content.loading!(view());
    holding.web = ["x"];
    await ledger.reload();
    const reads = () => log.filter((l) => l === "info skills:x").length;
    const before = reads();
    o.content.loading!(view());
    await settle();
    expect(reads()).toBe(before + 1);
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

  it("has the new suits after a tick and an untick, with Delete following", async () => {
    const { ledger, open } = await setup();
    const o = await open("skills", "x");
    o.view();
    onChange = () => void o.view();
    const off = () => find(o.view(), "delete-item")!.getAttribute("aria-disabled");
    await ledger.click("web", "skills", "x");
    await settle();
    expect(off()).toBe("true");
    expect(find(o.view(), "open-suit")).toBeDefined();
    await ledger.click("web", "skills", "x");
    await settle();
    expect(off()).toBeNull();
    expect(find(o.view(), "open-suit")).toBeUndefined();
  });

  it("still says a note was not saved after leaving and coming back", async () => {
    const { open } = await setup();
    failures.set("note", "disk full");
    const o = await open("skills", "x");
    type(o, "long");
    o.gone();
    o.content.onLeave!();
    await settle();
    const again = await open("skills", "x");
    expect(text(again.view("Notes"))).toContain("Not saved");
    expect(text(again.view("Notes"))).not.toContain("Saved as you type");
    failures.clear();
    type(again, "short");
    await vi.advanceTimersByTimeAsync(1100);
    expect(text(again.view("Notes"))).toContain("Saved as you type");
  });

  it("keeps what is shown when a later read fails", async () => {
    const { ledger, open } = await setup();
    const o = await open("skills", "x");
    o.view("Notes");
    failures.set("info", "busy");
    holding.web = ["x"];
    await ledger.reload();
    o.view("Notes");
    await settle();
    for (const full of [false, true]) {
      const nodes = o.view("Notes", full);
      expect(area(nodes)).toBeDefined();
      expect(text(nodes)).toContain("busy");
    }
  });

  it("says that frontmatter is not shown with the text", async () => {
    infos["skills:x"] = { text: { path: "SKILL.md", content: "body", truncated: false } };
    const o = await (await setup()).open("skills", "x");
    for (const nodes of [o.view("Content"), o.view("Overview", true)]) expect(text(nodes)).toContain("Frontmatter, which can hold tools and hooks, is not shown here.");
  });

  it("spells out what cannot be seen in a description and in a read error", async () => {
    infos["skills:x"] = { description: "safe \u202e tools\u{e0041} ❤\ufe0f" };
    const o = await (await setup()).open("skills", "x");
    expect(text(o.view())).toContain("safe \\u202e tools\\u{e0041} ❤\ufe0f");
    failures.set("info", "no \u202e read");
    const broken = await (await setup()).open("skills", "x");
    expect(text(broken.view())).toContain("no \\u202e read");
  });

  it("spells out hidden characters in paths, addresses and setting names", async () => {
    const { open } = await setup();
    infos["skills:x"] = { files: [{ path: "a\u202eb", size: 1 }], text: { path: "c\u200bd", content: "t", truncated: false } };
    infos["mcp:db"] = { mcp: { transport: "http", url: "https://e.com/\u200f", cwd: "x\u0007", envNames: ["K\u061c"], headerNames: ["H\u{e0041}"], differsIn: [] } };
    const file = text((await open("skills", "x")).view("Content"));
    expect(file).toContain("a\\u202eb");
    expect(file).toContain("c\\u200bd");
    const server = text((await open("mcp", "db")).view("Connection"));
    for (const shown of ["e.com/\\u200f", "x\\u0007", "K\\u061c", "H\\u{e0041}"]) expect(server).toContain(shown);
  });

  it("leaves the article alone while its text is the same", async () => {
    const { open } = await setup();
    infos["skills:x"] = { text: { path: "SKILL.md", content: "some *words*", truncated: false } };
    const o = await open("skills", "x");
    const page = new FakeNode("DIV");
    page.root = true;
    const draw = () => patchChildren(page as never, o.view("Content") as never);
    draw();
    const article = () => all([page]).find((n) => n.nodeName === "ARTICLE")!;
    const [first, words] = [article(), article().childNodes[0]!];
    const built = vi.spyOn(fakeDocument, "createElement");
    draw();
    expect(built.mock.calls.filter(([tag]) => tag === "em")).toEqual([]);
    built.mockRestore();
    expect(article()).toBe(first);
    expect(article().childNodes[0]).toBe(words);
    expect(textOf(article())).toBe("some words");
  });
});

describe("the usage block", () => {
  const item = (extra: object = {}) => ({ kind: "skills" as const, name: "x", uses: 1234, usesInSuits: 9, lastUsed: "2026-12-23", outputTokens: 13140, days: [["2026-12-23", 4]] as [string, number][], ...extra });
  const block = (nodes: FakeNode[]) => all(nodes).find((n) => n.getAttribute("data-key") === "usage")!;

  beforeEach(() => vi.setSystemTime(new Date(2026, 11, 24, 12)));

  it("shows times used, the share in suits, last use, tokens and the trend", async () => {
    const { open } = await setup();
    used["skills:x"] = { item: item(), counted: true, counting: undefined };
    const o = await open("skills", "x");
    for (const full of [false, true]) {
      const shown = text([block(o.view("Overview", full))]);
      for (const part of ["1,234", "Times used", "9 of 1,234 in suits", "Yesterday", "Last used", "13,140", "Output tokens", "Used under this name in any Claude Code session", "Claude Code only"])
        expect(shown).toContain(part);
      expect(shown).not.toContain("Still counting");
      expect(shown).not.toMatch(/\$|USD|cost/i);
      const bars = all([block(o.view("Overview", full))]).filter((n) => n.nodeName === "rect");
      expect(bars).toHaveLength(30);
      expect(bars[28]!.getAttribute("height")).not.toBe(bars[29]!.getAttribute("height"));
    }
  });

  it("has no tokens for a command", async () => {
    const { open } = await setup();
    used["commands:x"] = { item: item({ kind: "commands", outputTokens: undefined }), counted: true, counting: undefined };
    const shown = text([block((await open("commands", "x")).view())]);
    expect(shown).toContain("Times used");
    expect(shown).not.toContain("tokens");
  });

  it("marks numbers as still counting", async () => {
    const { open } = await setup();
    used["skills:x"] = { item: item(), counted: false, counting: "Still counting…" };
    const shown = text([block((await open("skills", "x")).view())]);
    expect(shown).toContain("Still counting…");
    expect(shown).toContain("1,234");
  });

  it("says why there is no number", async () => {
    const { open } = await setup();
    const o = await open("skills", "x");
    expect(text([block(o.view())])).toContain("No uses found.");
    used["skills:x"] = { item: undefined, counted: false, counting: undefined };
    expect(text([block(o.view())])).toContain("Not counted yet.");
    used["skills:x"] = { item: undefined, counted: false, counting: "Still counting…" };
    expect(text([block(o.view())])).toContain("Still counting…");
    // While it is counted, or could not be, no "No uses found."
    for (const counting of ["Still counting…", "Another count is running", "Could not count"]) {
      used["skills:x"] = { item: undefined, counted: true, counting };
      const shown = text([block(o.view())]);
      expect(shown).toContain(counting);
      expect(shown).not.toContain("No uses found.");
      expect(shown).not.toContain("Not counted yet.");
    }
  });

  it("records nothing for a rule", async () => {
    const { open } = await setup();
    const shown = text([block((await open("rules", "x")).view())]);
    expect(shown).toContain("Rules are always on; use is not recorded");
    expect(shown).not.toContain("Claude Code");
  });

  it("is on a server's overview too", async () => {
    const { open } = await setup();
    used["mcp:db"] = { item: item({ kind: "mcp", name: "db" }), counted: true, counting: undefined };
    expect(text([block((await open("mcp", "db")).view())])).toContain("Output tokens");
  });
});
