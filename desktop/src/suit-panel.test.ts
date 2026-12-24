import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "./actions";
import { suit } from "./api";
import { FakeNode, fakeDocument } from "./dom.fake";
import { type Grid } from "./grid";
import { type PanelContent, type PanelHost, type PanelView } from "./panel";
import { type Selection } from "./panel-state";
import { type SessionRow, type SessionsJson, suitContent, type SuitDeps } from "./suit-panel";

vi.mock("./api", () => ({ suit: vi.fn() }));
vi.stubGlobal("document", fakeDocument);

let log: string[];
let failures: Map<string, string>;
let sessions: SessionRow[];
let holding: Record<string, string[]>;
let descriptions: Record<string, string>;
let suits: { name: string; extends?: string[]; readOnly?: boolean; state?: string }[];
let reviewed: string[];
let now: string;

const session = (id: string, more: Partial<SessionRow> = {}): SessionRow => ({
  id,
  suits: ["web"],
  harness: "claude",
  cwd: `/work/${id}`,
  startedAt: now,
  running: false,
  ...more,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 24, 15, 0));
  now = new Date(2026, 11, 24, 9, 12).toISOString();
  log = [];
  failures = new Map();
  sessions = [];
  holding = { base: ["x"], web: ["y"] };
  descriptions = { web: "Old words" };
  suits = [{ name: "base" }, { name: "web", extends: ["base"] }];
  reviewed = [];
  vi.mocked(suit).mockImplementation(async (args, input) => {
    log.push(input === undefined ? args.join(" ") : `${args.join(" ")} <${input}`);
    const failure = failures.get(args[0]!);
    if (failure !== undefined) throw new Error(failure);
    if (args[0] === "sessions") return { state: "ok", sessions };
    if (args[0] === "describe") {
      const description = input!.replace(/\n/g, " ").trim();
      descriptions[args[1]!] = description;
      return { state: "ok", suit: args[1], description };
    }
    if (args[0] === "edit") holding[args[1]!] = [...holding[args[1]!]!, args[3]!.split(":")[1]!];
    if (args[0] === "rename") {
      suits = suits.map((s) => (s.name === args[1] ? { ...s, name: args[2]! } : s));
      holding[args[2]!] = holding[args[1]!]!;
      descriptions[args[2]!] = descriptions[args[1]!]!;
    }
    if (args[0] === "library") {
      const has = (name: string) => suits.map((s) => s.name).filter((s) => holding[s]?.includes(name));
      return { items: ["x", "y"].map((name) => ({ kind: "skills", name, state: "library", suits: has(name) })), mcp: [] };
    }
    if (args[0] === "list") {
      return {
        suits: suits.map((s) => ({
          name: s.name,
          origin: "local",
          review: "",
          state: s.state ?? "current",
          extends: s.extends ?? [],
          readOnly: s.readOnly ?? false,
          description: descriptions[s.name],
        })),
      };
    }
    return { state: "ok" };
  });
});
afterEach(() => vi.useRealTimers());

const settle = () => vi.advanceTimersByTimeAsync(0);

interface Open {
  content: PanelContent;
  view(tab?: string, full?: boolean): FakeNode[];
  /** As the panel does when the selection goes. */
  close(): void;
  rename(to: string): void;
  tabs: string[];
  opened: Selection[];
}

async function setup(read?: SuitDeps["sessions"]) {
  const ledger: Ledger = new Ledger({ changed: () => {}, status: (k, t) => log.push(`${k}: ${t}`), chooseDonor: async () => undefined, chooseSettings: async () => undefined, unsaved: () => {} });
  await ledger.reload();
  const deps: SuitDeps = {
    sessions: read ?? ((name) => ledger.read(["sessions", "--suit", name]) as Promise<SessionsJson>),
    openReview: (name) => void reviewed.push(name),
  };
  const open = async (name = "web"): Promise<Open> => {
    let wanted = true;
    let selected = name;
    const tabs: string[] = [];
    const opened: Selection[] = [];
    const host: PanelHost = {
      get selection(): Selection {
        return { type: "suit", name: selected };
      },
      drafts: ledger,
      wanted: () => wanted,
      redraw: () => {},
      showTab: (t) => void tabs.push(t),
      open: (to) => void opened.push(to),
    };
    const content = suitContent(deps)(host);
    const view = (tab = "Overview", full = false): FakeNode[] => {
      const v: PanelView = { tab, full, grid: ledger.grid()! as Grid };
      return (full ? content.fullPage!(v) : [...content.lead!(v), ...content.body(v)]) as unknown as FakeNode[];
    };
    await settle();
    return {
      content,
      view,
      tabs,
      opened,
      close: () => {
        wanted = false;
        content.onLeave!();
      },
      rename: (to) => {
        selected = to;
        content.onRename!(to);
      },
    };
  };
  return { ledger, open };
}

const all = (nodes: FakeNode[]) => nodes.flatMap((n) => [n, ...n.all()]).filter((n) => n.nodeType === 1);
const textOf = (node: FakeNode): string => (node.nodeType === 3 ? node.data : node.childNodes.map(textOf).join(""));
const text = (nodes: FakeNode[]) => nodes.map(textOf).join(" ");
const find = (nodes: FakeNode[], action: string) => all(nodes).find((n) => n.getAttribute("data-action") === action);
const area = (nodes: FakeNode[]) => all(nodes).find((n) => n.nodeName === "TEXTAREA")!;
const event = (type: string, target: FakeNode) => ({ type, target, preventDefault: () => {} }) as unknown as Event;
const click = (o: Open, node: FakeNode) => o.content.on!(event("click", node));
function type(o: Open, value: string): void {
  o.content.on!(event("input", Object.assign(area(o.view()), { value })));
}
const count = (command: string) => log.filter((l) => l.startsWith(`${command} `)).length;

describe("the suit content", () => {
  it("is loading until the sessions are read or have failed", async () => {
    const view = { tab: "Overview", full: false, grid: { columns: [], groups: [] } };
    const held = await setup(() => new Promise<SessionsJson>(() => {}));
    expect((await held.open()).content.loading!(view)).toBe(true);
    expect((await (await setup()).open()).content.loading!(view)).toBe(false);
    failures.set("sessions", "busy");
    expect((await (await setup()).open()).content.loading!(view)).toBe(false);
  });

  it("has its tabs docked and none on the full page", async () => {
    const { open } = await setup();
    const o = await open();
    expect(o.content.tabs!(false)).toEqual(["Overview", "Items", "Sessions"]);
    expect(o.content.tabs!(true)).toEqual([]);
  });

  it("writes the description after typing stops, and shows what was written when reopened", async () => {
    const { open } = await setup();
    const o = await open();
    expect(textOf(area(o.view()))).toBe("Old words");
    type(o, "new\nwords ");
    await vi.advanceTimersByTimeAsync(1100);
    expect(log).toContain("describe web <new\nwords ");
    expect(textOf(area((await open()).view()))).toBe("new words");
  });

  it("holds a quit for a description typed just before it", async () => {
    const { ledger, open } = await setup();
    const o = await open();
    type(o, "bye");
    o.content.onLeave!();
    await expect(ledger.close()).resolves.toBe(true);
    expect(count("describe")).toBe(1);
  });

  it("keeps the text of a description that was not saved, with the CLI's reason", async () => {
    const { open } = await setup();
    failures.set("describe", "at most 2 KiB");
    const o = await open();
    type(o, "long");
    await vi.advanceTimersByTimeAsync(1100);
    expect(log).toContain("error: Not saved: at most 2 KiB");
    expect(textOf(area(o.view()))).toBe("long");
    expect(text(o.view())).toContain("Not saved");
  });

  it("has no field for a read-only suit", async () => {
    suits[1]!.readOnly = true;
    const { open } = await setup();
    const nodes = (await open()).view();
    expect(area(nodes)).toBeUndefined();
    expect(text(nodes)).toContain("Old words");
    expect(text(nodes)).toContain("Read-only");
  });

  it("opens the parents and lists the items by kind, each opening its own", async () => {
    const { open } = await setup();
    const o = await open();
    const nodes = o.view("Items");
    expect(text(nodes)).toContain("Extends base");
    expect(text(nodes)).toContain("Skills");
    expect(text(nodes)).toContain("From base");
    click(o, find(nodes, "open-suit")!);
    click(o, find(nodes, "open-item")!);
    expect(o.opened).toEqual([
      { type: "suit", name: "base" },
      { type: "item", kind: "skills", name: "x" },
    ]);
    click(o, find(o.view(), "show-items")!);
    expect(o.tabs).toEqual(["Items"]);
  });

  it("has a tick in its items at once", async () => {
    const { ledger, open } = await setup();
    holding.web = [];
    await ledger.reload();
    const o = await open();
    expect(text(o.view())).toContain("1 item in this suit");
    await ledger.click("web", "skills", "y");
    expect(text(o.view())).toContain("2 items in this suit");
  });

  it("says the review state and leads into the review", async () => {
    const { ledger, open } = await setup();
    const o = await open();
    // An approved suit still leads into the review: what was left out can be approved there.
    expect(text(o.view())).toContain("Approved · Review again");
    click(o, find(o.view(), "review")!);
    expect(reviewed.splice(0)).toEqual(["web"]);
    suits[1]!.state = "drifted";
    await ledger.reload();
    expect(text(o.view())).toContain("Needs review");
    click(o, find(o.view(), "review")!);
    expect(reviewed).toEqual(["web"]);
  });

  it("says how to start the first session", async () => {
    const { open } = await setup();
    const o = await open();
    expect(text(o.view("Sessions"))).toContain("No sessions yet");
    expect(text(o.view("Sessions"))).toContain("suit run web");
  });

  it("shows running sessions first, then the last 10 others, never as ended", async () => {
    sessions = [
      ...Array.from({ length: 12 }, (_, i) => session(`old${i}`)),
      session("live", { running: true, harness: "codex", cwd: "/a/har\u202ebour" }),
    ];
    const { open } = await setup();
    const o = await open();
    for (const full of [false, true]) {
      const shown = text(o.view("Sessions", full));
      expect(shown).toContain("har\\u202ebour");
      expect(shown.indexOf("har\\u202ebour")).toBeLessThan(shown.indexOf("old0"));
      expect(shown).toContain("old9");
      expect(shown).not.toContain("old10");
      expect(shown).toContain("Codex");
      expect(shown).toContain("Started 09:12");
      expect(shown).not.toMatch(/ended/i);
    }
  });

  it("dates a session of another day", async () => {
    sessions = [
      session("a", { startedAt: new Date(2026, 11, 23, 17, 20).toISOString() }),
      session("b", { startedAt: new Date(2026, 11, 21, 14, 6).toISOString() }),
      session("c", { startedAt: new Date(2025, 0, 2, 8, 0).toISOString() }),
    ];
    const { open } = await setup();
    const shown = text((await open()).view("Sessions"));
    for (const when of ["Started yesterday, 17:20", "Started Mon, 14:06", "Started 2 Jan 2025, 08:00"]) expect(shown).toContain(when);
  });

  it("reads the sessions every 15 seconds and on focus, only while it is open", async () => {
    const { open } = await setup();
    const o = await open();
    expect(count("sessions")).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(count("sessions")).toBe(2);
    o.content.refresh!();
    await settle();
    expect(count("sessions")).toBe(3);
    // A quit or a rename asks for a save, and the panel stays.
    o.content.onLeave!();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(count("sessions")).toBe(4);
    o.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count("sessions")).toBe(4);
  });

  it("keeps the list when a later read of the sessions fails", async () => {
    sessions = [session("kept")];
    const { open } = await setup();
    const o = await open();
    failures.set("sessions", "busy");
    await vi.advanceTimersByTimeAsync(15_000);
    const shown = text(o.view("Sessions"));
    expect(shown).toContain("busy");
    expect(shown).toContain("kept");
  });

  it("follows a rename: the draft stays with the suit and the sessions are read by the new name", async () => {
    const { ledger, open } = await setup();
    const o = await open();
    failures.set("describe", "no");
    type(o, "mine");
    o.content.onLeave!();
    await ledger.rename("web", "site");
    o.rename("site");
    await settle();
    expect(log).toContain("sessions --suit site");
    expect(textOf(area(o.view()))).toBe("mine");
    failures.clear();
    type(o, "mine too");
    await vi.advanceTimersByTimeAsync(1100);
    expect(log).toContain("describe site <mine too");
  });

  it("has the items in the reader of the full page, the description and sessions beside them", async () => {
    sessions = [session("kept")];
    const { open } = await setup();
    const nodes = (await open()).view("Overview", true);
    const column = (name: string) => text([all(nodes).find((n) => n.getAttribute("data-key") === name)!]);
    expect(column("reader")).toContain("From base");
    expect(column("reader")).not.toContain("Description");
    expect(column("context")).not.toContain("From base");
    const beside = column("context");
    expect(beside.indexOf("Description")).toBeGreaterThanOrEqual(0);
    expect(beside.indexOf("Description")).toBeLessThan(beside.indexOf("kept"));
  });

  it("spells out hidden characters of a read-only description, but not in the field", async () => {
    descriptions.web = "a\u202eb\u200b\nc";
    suits[1]!.readOnly = true;
    const { ledger, open } = await setup();
    const o = await open();
    expect(text(o.view())).toContain("a\\u202eb\\u200b\nc");
    suits[1]!.readOnly = false;
    await ledger.reload();
    expect(textOf(area(o.view()))).toBe("a\u202eb\u200b\nc");
  });

  it("writes to the suit it was typed in after another one is opened", async () => {
    const { open } = await setup();
    const a = await open("web");
    type(a, "for web");
    a.close();
    const b = await open("base");
    await vi.advanceTimersByTimeAsync(2000);
    b.content.onLeave!();
    await settle();
    expect(log.filter((l) => l.startsWith("describe "))).toEqual(["describe web <for web"]);
    expect(textOf(area(b.view()))).toBe("");
  });

  it("ignores a sessions read that resolves after close or rename", async () => {
    const held: ((answer: SessionsJson) => void)[] = [];
    const answer = (id: string): SessionsJson => ({ state: "ok", sessions: [session(id)] });
    const { ledger, open } = await setup(() => new Promise((resolve) => held.push(resolve)));

    const closed = await open();
    closed.close();
    held[0]!(answer("late"));
    await settle();
    expect(text(closed.view("Sessions"))).not.toContain("late");

    const renamed = await open();
    await ledger.rename("web", "site");
    renamed.rename("site");
    held[2]!(answer("new-name"));
    held[1]!(answer("old-name"));
    await settle();
    const shown = text(renamed.view("Sessions"));
    expect(shown).toContain("new-name");
    expect(shown).not.toContain("old-name");
  });
});
