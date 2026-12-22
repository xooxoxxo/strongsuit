import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditQueue, Ledger, refresh, toggle, type Hooks } from "./actions";
import { suit } from "./api";
import { buildGrid, type Cell, type Kind, type LibraryJson, type ListRow } from "./grid";

vi.mock("./api", () => ({ suit: vi.fn() }));
const call = vi.mocked(suit);

const row = (name: string, over: Partial<ListRow> = {}): ListRow => ({
  name,
  origin: "local",
  review: "reviewed",
  state: "current",
  extends: [],
  readOnly: false,
  ...over,
});

/** A `suit` that keeps each suit's own items in memory. */
let own: Record<string, string[]>;
let suits: ListRow[];
let log: string[];
/** Commands (by their first word) that wait until released. */
let held: Map<string, (() => void)[]>;
let failures: Map<string, string>;
let notes: string[];

function library(): LibraryJson {
  const naming = (ref: string) => Object.keys(own).filter((s) => own[s]!.includes(ref));
  return {
    items: ["x", "y"].map((name) => ({ kind: "skills" as const, name, state: "library" as const, suits: naming(`skills:${name}`) })),
    mcp: [{ name: "db", suits: naming("mcp:db") }],
  };
}

function answer(args: string[]): unknown {
  const [command, name] = args;
  const failure = failures.get(command!);
  if (failure !== undefined) throw failure;
  if (command === "library") return structuredClone(library());
  if (command === "list") return { suits: structuredClone(suits) };
  if (command === "edit") {
    const [, , flag, ref] = args;
    own[name!] = flag === "--add" ? [...own[name!]!, ref!] : own[name!]!.filter((r) => r !== ref);
    return { state: "ok", suit: name, added: [], removed: [], notes };
  }
  return { state: "ok" };
}

function release(command: string): void {
  held.get(command)?.splice(0).forEach((go) => go());
}

beforeEach(() => {
  own = { base: ["skills:x", "mcp:db"], web: [], solo: [] };
  suits = [row("base"), row("solo"), row("web", { extends: ["base"] })];
  log = [];
  held = new Map();
  failures = new Map();
  notes = [];
  call.mockReset();
  call.mockImplementation(async (args) => {
    log.push(args.join(" "));
    // Read before waiting: a held answer is as old as its request.
    let result: unknown;
    let failed: unknown;
    try {
      result = answer(args);
    } catch (e) {
      failed = e;
    }
    const waiting = held.get(args[0]!);
    if (waiting !== undefined) await new Promise<void>((go) => waiting.push(go));
    if (failed !== undefined) throw failed;
    return result;
  });
});

const tick = () => new Promise((done) => setTimeout(done, 0));

async function ledger(over: Partial<Hooks> = {}) {
  const status: [string, string][] = [];
  const seen: (Cell | undefined)[] = [];
  const hooks: Hooks = {
    changed: () => seen.push(cellOf(it, "solo", "skills", "x")),
    status: (kind, text) => status.push([kind, text]),
    chooseDonor: async () => undefined,
    ...over,
  };
  const it: Ledger = new Ledger(hooks);
  await it.reload();
  log = [];
  seen.length = 0;
  return { it, status, seen };
}

function cellOf(it: Ledger, suitName: string, kind: Kind, name: string): Cell | undefined {
  return it.grid()?.groups.flatMap((g) => g.rows).find((r) => r.kind === kind && r.name === name)?.cells[suitName];
}

const writes = () => log.filter((l) => !l.startsWith("library") && !l.startsWith("list"));

describe("refresh", () => {
  it("calls library then list and builds the grid", async () => {
    const grid = await refresh();
    expect(log).toEqual(["library", "list"]);
    expect(grid).toEqual(buildGrid(library(), suits));
  });
});

describe("toggle", () => {
  const rows = () => buildGrid(library(), suits).groups.flatMap((g) => g.rows);

  it("builds add and remove args", () => {
    const x = rows().find((r) => r.name === "x")!;
    expect(toggle("solo", x)).toEqual(["edit", "solo", "--add", "skills:x"]);
    expect(toggle("base", x)).toEqual(["edit", "base", "--remove", "skills:x"]);
  });

  it("names the donor of an mcp add", () => {
    const db = rows().find((r) => r.name === "db")!;
    expect(toggle("solo", db, "base")).toEqual(["edit", "solo", "--add", "mcp:db", "--from", "base"]);
    expect(toggle("base", db)).toEqual(["edit", "base", "--remove", "mcp:db"]);
  });
});

describe("click", () => {
  it("flips the cell at once, edits, then reads again", async () => {
    const { it: l, seen } = await ledger();
    held.set("edit", []);
    const done = l.click("solo", "skills", "x");
    expect(cellOf(l, "solo", "skills", "x")).toBe("own");
    expect(seen).toEqual(["own"]);
    await tick();
    release("edit");
    await done;
    expect(log).toEqual(["edit solo --add skills:x", "library", "list"]);
    expect(cellOf(l, "solo", "skills", "x")).toBe("own");
  });

  it("mcp add picks the only donor", async () => {
    const chooseDonor = vi.fn();
    const { it: l } = await ledger({ chooseDonor });
    await l.click("solo", "mcp", "db");
    expect(writes()).toEqual(["edit solo --add mcp:db --from base"]);
    expect(chooseDonor).not.toHaveBeenCalled();
  });

  it("mcp add asks which donor when there are several, and a cancel writes nothing", async () => {
    own.solo = ["mcp:db"];
    suits.push(row("zed"));
    own.zed = [];
    const chooseDonor = vi.fn<Hooks["chooseDonor"]>().mockResolvedValueOnce(undefined).mockResolvedValueOnce("solo");
    const { it: l } = await ledger({ chooseDonor });
    await l.click("zed", "mcp", "db");
    expect(log).toEqual([]);
    expect(cellOf(l, "zed", "mcp", "db")).toBe("none");
    await l.click("zed", "mcp", "db");
    expect(chooseDonor).toHaveBeenLastCalledWith("zed", "db", ["base", "solo"]);
    expect(writes()).toEqual(["edit zed --add mcp:db --from solo"]);
  });

  it("error reverts the cell and shows the message", async () => {
    const { it: l, status, seen } = await ledger();
    failures.set("edit", "suit 'solo' changed");
    await l.click("solo", "skills", "x");
    expect(seen[0]).toBe("own");
    expect(cellOf(l, "solo", "skills", "x")).toBe("none");
    expect(status).toEqual([["error", "suit 'solo' changed"]]);
    expect(log).toEqual(["edit solo --add skills:x", "library", "list"]);
  });

  it("shows the CLI notes", async () => {
    const { it: l, status } = await ledger();
    notes = ["skills:x already in base", "second"];
    await l.click("solo", "skills", "x");
    expect(status).toEqual([["note", "skills:x already in base · second"]]);
  });

  it("read-only column ignores clicks", async () => {
    suits = [row("base"), row("solo", { readOnly: true }), row("web")];
    const { it: l } = await ledger();
    await l.click("solo", "skills", "x");
    await l.click("solo", "mcp", "db");
    expect(log).toEqual([]);
    expect(cellOf(l, "solo", "skills", "x")).toBe("none");
  });

  it("inherited cell ignores clicks", async () => {
    const { it: l } = await ledger();
    expect(cellOf(l, "web", "skills", "x")).toBe("inherited");
    await l.click("web", "skills", "x");
    expect(log).toEqual([]);
  });

  it("keeps the written state when the read after it fails", async () => {
    const { it: l, status } = await ledger();
    failures.set("list", "boom");
    await l.click("solo", "skills", "x");
    expect(cellOf(l, "solo", "skills", "x")).toBe("own");
    expect(status).toEqual([["error", "boom"]]);
  });
});

describe("order", () => {
  it("queue runs edits in order", async () => {
    const queue = new EditQueue();
    const ran: number[] = [];
    let go!: () => void;
    void queue.push(async () => {
      await new Promise<void>((done) => (go = done));
      ran.push(1);
    });
    const last = queue.push(async () => void ran.push(2));
    await tick();
    expect(ran).toEqual([]);
    go();
    await last;
    expect(ran).toEqual([1, 2]);
  });

  it("queue goes on after an op that throws", async () => {
    const queue = new EditQueue();
    const ran: number[] = [];
    void queue.push(async () => {
      throw new Error("no");
    });
    await queue.push(async () => void ran.push(2));
    expect(ran).toEqual([2]);
  });

  it("two quick clicks write add then remove", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    const first = l.click("solo", "skills", "x");
    const second = l.click("solo", "skills", "x");
    expect(cellOf(l, "solo", "skills", "x")).toBe("none");
    await tick();
    expect(writes()).toEqual(["edit solo --add skills:x"]);
    release("edit");
    await first;
    // The first edit's read shows the tick, but the second edit is still queued.
    expect(cellOf(l, "solo", "skills", "x")).toBe("none");
    await tick();
    release("edit");
    await second;
    expect(writes()).toEqual(["edit solo --add skills:x", "edit solo --remove skills:x"]);
    expect(cellOf(l, "solo", "skills", "x")).toBe("none");
  });

  it("a stale response never shows over a newer edit", async () => {
    const { it: l, seen } = await ledger();
    held.set("list", []);
    const stale = l.reload(); // as on window focus, before the click
    await tick();
    const done = l.click("solo", "skills", "x");
    held.delete("library");
    for (let i = 0; i < 3; i++) {
      release("list");
      await tick();
    }
    await Promise.all([stale, done]);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((c) => c === "own")).toBe(true);
  });

  it("asks once when several refreshes wait", async () => {
    const { it: l } = await ledger();
    await Promise.all([l.reload(), l.reload(), l.reload()]);
    expect(log).toEqual(["library", "list"]);
  });
});

describe("suits", () => {
  it("new, rename and delete write through the queue and read again", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    const edit = l.click("solo", "skills", "x");
    const all = [l.create("fresh"), l.rename("solo", "alone"), l.remove("web")];
    await tick();
    expect(log).toEqual(["edit solo --add skills:x"]);
    release("edit");
    await Promise.all([edit, ...all]);
    expect(writes()).toEqual(["edit solo --add skills:x", "new fresh", "rename solo alone", "delete web"]);
    expect(log.slice(-2)).toEqual(["library", "list"]);
  });

  it("shows the CLI error and resolves false", async () => {
    const { it: l, status } = await ledger();
    failures.set("delete", "suit 'base' is extended by 'web'");
    expect(await l.remove("base")).toBe(false);
    expect(status).toEqual([["error", "suit 'base' is extended by 'web'"]]);
    failures.clear();
    expect(await l.create("fresh")).toBe(true);
  });
});
