import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditQueue, Ledger, refresh, StatusLine, toggle, type Hooks } from "./actions";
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
/** The MCP library: server or former copy name → its settings. */
let stock: Record<string, string>;
/** Each suit's settings per server it defines. */
let settings: Record<string, Record<string, string>>;
/** Library files that can't be read, with why. */
let broken: Record<string, string>;

/** As `suit library --json`: a former copy is listed with its server, not as a row. */
function servers(): LibraryJson["mcp"] {
  const naming = (name: string) => Object.keys(own).filter((s) => own[s]!.includes(`mcp:${name}`));
  const names = [...new Set(["db", ...Object.keys(stock)])].filter((n) => !n.includes("-from-"));
  return names.map((name) => ({
    name,
    suits: naming(name),
    inLibrary: name in stock,
    copies: Object.keys(stock)
      .filter((c) => c.startsWith(`${name}-from-`))
      .map((c) => ({ name: c, suit: c.slice(name.length + "-from-".length) })),
    ...(broken[name] === undefined ? {} : { error: broken[name] }),
  }));
}

/** Keeps a suit's server as the CLI does, and says under which name. */
function keep(suitName: string, server: string): { server: string; as: string } {
  const value = settings[suitName]![server]!;
  const as = server in stock && stock[server] !== value ? `${server}-from-${suitName}` : server;
  stock[as] = value;
  return { server, as };
}

function library(): LibraryJson {
  const naming = (ref: string) => Object.keys(own).filter((s) => own[s]!.includes(ref));
  return {
    items: ["x", "y"].map((name) => ({ kind: "skills" as const, name, state: "library" as const, suits: naming(`skills:${name}`) })),
    mcp: servers(),
  };
}

function answer(args: string[]): unknown {
  const [command, name] = args;
  const failure = failures.get(command!);
  if (failure !== undefined) throw failure;
  if (command === "library") return structuredClone(library());
  if (command === "list") return { suits: structuredClone(suits) };
  if (command === "edit") {
    const [, , flag, ref, how, source] = args;
    const server = ref!.startsWith("mcp:") ? ref!.slice(4) : undefined;
    const kept: { server: string; as: string }[] = [];
    if (server !== undefined && flag === "--add") {
      const value = how === "--from" ? settings[source!]![server] : stock[how === "--copy" ? source! : server];
      if (value === undefined) throw new Error(`mcp:${server} is not in the library`);
      (settings[name!] ??= {})[server] = value;
    } else if (server !== undefined) {
      kept.push(keep(name!, server));
      delete settings[name!]![server];
    }
    own[name!] = flag === "--add" ? [...own[name!]!, ref!] : own[name!]!.filter((r) => r !== ref);
    return { state: "ok", suit: name, added: [], removed: [], notes, kept };
  }
  if (command === "delete") {
    const kept = Object.keys(settings[name!] ?? {}).map((server) => keep(name!, server));
    return { state: "ok", suit: name, kept };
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
  stock = {};
  broken = {};
  settings = { base: { db: "one" } };
  call.mockReset();
  call.mockImplementation(async (args, input) => {
    log.push(input === undefined ? args.join(" ") : `${args.join(" ")} <${input}`);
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
    chooseSettings: async () => undefined,
    unsaved: () => {},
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
  it("starts list only when library has answered", async () => {
    held.set("library", []);
    const reading = refresh();
    await tick();
    expect(log).toEqual(["library"]);
    release("library");
    const grid = await reading;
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

  it("names where an mcp add takes its settings from", () => {
    const db = rows().find((r) => r.name === "db")!;
    expect(toggle("solo", db, { flag: "--from", name: "base" })).toEqual(["edit", "solo", "--add", "mcp:db", "--from", "base"]);
    expect(toggle("solo", db, { flag: "--copy", name: "db" })).toEqual(["edit", "solo", "--add", "mcp:db", "--copy", "db"]);
    expect(toggle("solo", db)).toEqual(["edit", "solo", "--add", "mcp:db"]);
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
    settings.solo = { db: "two" };
    suits.push(row("zed"));
    own.zed = [];
    const chooseDonor = vi.fn<Hooks["chooseDonor"]>().mockResolvedValueOnce(undefined).mockResolvedValueOnce("solo");
    const { it: l } = await ledger({ chooseDonor });
    await l.click("zed", "mcp", "db");
    expect(writes()).toEqual([]);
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

describe("ticking an mcp server", () => {
  const mcpRow = (l: Ledger) => l.grid()!.groups.flatMap((g) => g.rows).find((r) => r.kind === "mcp" && r.name === "db");

  it("untick the last use keeps the row, and a tick gives the same settings", async () => {
    const chooseSettings = vi.fn<Hooks["chooseSettings"]>();
    const chooseDonor = vi.fn<Hooks["chooseDonor"]>();
    const { it: l, status } = await ledger({ chooseSettings, chooseDonor });
    await l.click("base", "mcp", "db");
    expect(mcpRow(l)?.cells).toEqual({ base: "none", solo: "none", web: "none" });
    await l.click("base", "mcp", "db");
    expect(writes()).toEqual(["edit base --remove mcp:db", "edit base --add mcp:db"]);
    expect(settings.base).toEqual({ db: "one" });
    expect(cellOf(l, "base", "mcp", "db")).toBe("own");
    expect(chooseSettings).not.toHaveBeenCalled();
    expect(chooseDonor).not.toHaveBeenCalled();
    expect(status).toEqual([]);
  });

  it("waits for an untick still being written before it decides", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    const first = l.click("base", "mcp", "db");
    const second = l.click("base", "mcp", "db");
    await tick();
    release("edit");
    await first;
    await tick();
    release("edit");
    await second;
    expect(writes()).toEqual(["edit base --remove mcp:db", "edit base --add mcp:db"]);
  });

  it("takes the library's copy, not a suit's", async () => {
    stock.db = "library";
    const { it: l } = await ledger();
    await l.click("solo", "mcp", "db");
    expect(writes()).toEqual(["edit solo --add mcp:db"]);
    expect(settings.solo).toEqual({ db: "library" });
  });

  it("adds once on two quick ticks", async () => {
    stock.db = "library";
    const { it: l } = await ledger();
    await Promise.all([l.click("solo", "mcp", "db"), l.click("solo", "mcp", "db")]);
    expect(writes()).toEqual(["edit solo --add mcp:db"]);
  });

  it("asks which settings when the suit had its own, those first", async () => {
    stock = { db: "library", "db-from-base": "other", "db-from-solo": "mine", "db-from-solo-2": "mine too" };
    const chooseSettings = vi.fn<Hooks["chooseSettings"]>().mockResolvedValue(undefined);
    const { it: l } = await ledger({ chooseSettings });
    await l.click("solo", "mcp", "db");
    expect(chooseSettings).toHaveBeenCalledWith("solo", "db", [
      { flag: "--copy", name: "db-from-solo" },
      { flag: "--copy", name: "db-from-solo-2" },
      { flag: "--copy", name: "db" },
    ]);
    expect(writes()).toEqual([]);
    expect(cellOf(l, "solo", "mcp", "db")).toBe("none");
    chooseSettings.mockImplementation(async (_t, _s, choices) => choices[2]);
    await l.click("solo", "mcp", "db");
    expect(writes()).toEqual(["edit solo --add mcp:db --copy db"]);
    expect(settings.solo).toEqual({ db: "library" });
  });

  it("counts a numbered copy the library list gives to another suit name, as the CLI does", async () => {
    stock = { db: "library", "db-from-solo-2": "mine" };
    const chooseSettings = vi.fn<Hooks["chooseSettings"]>().mockImplementation(async (_t, _s, choices) => choices[0]);
    const { it: l } = await ledger({ chooseSettings });
    await l.click("solo", "mcp", "db");
    expect(writes()).toEqual(["edit solo --add mcp:db --copy db-from-solo-2"]);
  });

  it("offers a former copy and the other suits when the library has no copy", async () => {
    stock = { "db-from-solo": "mine" };
    const chooseSettings = vi.fn<Hooks["chooseSettings"]>().mockImplementation(async (_t, _s, choices) => choices[0]);
    const { it: l } = await ledger({ chooseSettings });
    await l.click("solo", "mcp", "db");
    expect(chooseSettings).toHaveBeenCalledWith("solo", "db", [
      { flag: "--copy", name: "db-from-solo" },
      { flag: "--from", name: "base" },
    ]);
    expect(writes()).toEqual(["edit solo --add mcp:db --copy db-from-solo"]);
  });

  it("says why a server the library can't read is not added", async () => {
    stock.db = "x";
    broken.db = "db.yaml: unknown field";
    const { it: l, status } = await ledger();
    await l.click("solo", "mcp", "db");
    expect(writes()).toEqual([]);
    expect(status).toEqual([["error", "Can’t add the MCP server “db”: db.yaml: unknown field"]]);
  });

  it("says so when there is nothing to copy it from", async () => {
    own.base = [];
    const { it: l, status } = await ledger();
    await l.click("solo", "mcp", "db");
    expect(writes()).toEqual([]);
    expect(status).toEqual([["error", "No other suit defines the MCP server “db”, so there is nothing to copy it from."]]);
  });

  it("writes nothing when the library can't be read", async () => {
    const { it: l, status } = await ledger();
    failures.set("library", "boom");
    await l.click("solo", "mcp", "db");
    expect(writes()).toEqual([]);
    expect(status).toEqual([["error", "boom"]]);
  });

  it("writes nothing when the cell changed while the choice was open", async () => {
    stock = { db: "library", "db-from-solo": "mine" };
    let answer!: () => void;
    const { it: l } = await ledger({
      chooseSettings: (_t, _s, choices) => new Promise((done) => (answer = () => done(choices[0]))),
    });
    const asked = l.click("solo", "mcp", "db");
    await tick();
    own.solo = ["mcp:db"];
    await l.reload();
    answer();
    await asked;
    expect(writes()).toEqual([]);
  });

  it("marks the cell while it is being decided", async () => {
    stock.db = "library";
    const { it: l } = await ledger();
    const pending = () => mcpRow(l)?.pending;
    held.set("library", []);
    const done = l.click("solo", "mcp", "db");
    expect(pending()).toEqual(["solo"]);
    await tick();
    release("library");
    held.clear();
    await done;
    expect(pending()).toBeUndefined();
  });

  it.each([
    ["chooseSettings", { db: "library", "db-from-solo": "mine" }],
    ["chooseDonor", {}],
  ] as const)("opens one %s dialog on a double click", async (hook, library) => {
    stock = { ...library };
    own.zed = ["mcp:db"];
    settings.zed = { db: "two" };
    suits.push(row("zed"));
    const answers: (() => void)[] = [];
    const ask = vi.fn(() => new Promise<undefined>((done) => answers.push(() => done(undefined))));
    const { it: l } = await ledger({ [hook]: ask });
    const first = l.click("solo", "mcp", "db");
    const second = l.click("solo", "mcp", "db");
    await tick();
    expect(ask).toHaveBeenCalledTimes(1);
    answers.forEach((go) => go());
    await Promise.all([first, second]);
    // Cancelled: the next click asks again.
    const third = l.click("solo", "mcp", "db");
    await tick();
    expect(ask).toHaveBeenCalledTimes(2);
    answers[1]!();
    await third;
  });

  it("asks before taking a lone kept copy that may be another suit's", async () => {
    own.base = [];
    stock = { "db-from-solo-2": "whose" };
    const chooseSettings = vi.fn<Hooks["chooseSettings"]>().mockResolvedValue(undefined);
    const { it: l } = await ledger({ chooseSettings });
    await l.click("solo", "mcp", "db");
    expect(chooseSettings).toHaveBeenCalledWith("solo", "db", [{ flag: "--copy", name: "db-from-solo-2" }]);
    expect(writes()).toEqual([]);
  });

  it("takes a lone kept copy of the suit's own without asking", async () => {
    own.base = [];
    stock = { "db-from-solo": "mine" };
    const chooseSettings = vi.fn<Hooks["chooseSettings"]>();
    const { it: l } = await ledger({ chooseSettings });
    await l.click("solo", "mcp", "db");
    expect(chooseSettings).not.toHaveBeenCalled();
    expect(writes()).toEqual(["edit solo --add mcp:db --copy db-from-solo"]);
  });

  it("names the copy an untick or a delete was kept as", async () => {
    stock.db = "library";
    const { it: l, status } = await ledger();
    await l.click("base", "mcp", "db");
    expect(status).toEqual([["note", "“db” was kept in the library as “db-from-base”"]]);
    status.length = 0;
    settings.solo = { db: "solo's" };
    await l.remove("solo");
    expect(status).toEqual([["note", "“db” was kept in the library as “db-from-solo”"]]);
  });
});

describe("status line", () => {
  function line() {
    const shown: [string, string][] = [];
    const status = new StatusLine((kind, text) => shown.push([kind, text]));
    return { status, last: () => shown.at(-1) };
  }

  it("keeps the edit error when the read after it fails too", async () => {
    const { status, last } = line();
    const { it: l } = await ledger({ status: (kind, text) => status.show(kind, text) });
    failures.set("edit", "suit 'solo' changed");
    failures.set("list", "list broke");
    await l.click("solo", "skills", "x");
    expect(log).toEqual(["edit solo --add skills:x", "library", "list"]);
    expect(last()).toEqual(["error", "suit 'solo' changed"]);
  });

  it("holds the first error until cleared; a note does not replace it", () => {
    const { status, last } = line();
    status.show("note", "a note");
    status.show("error", "first");
    status.show("error", "second");
    status.show("note", "another");
    expect(last()).toEqual(["error", "first"]);
    status.clear();
    expect(last()).toEqual(["", ""]);
    status.show("error", "third");
    expect(last()).toEqual(["error", "third"]);
  });
});

describe("a queued rename or delete", () => {
  const busy = (l: Ledger) => l.grid()!.columns.filter((c) => c.busy).map((c) => c.name);

  it.each([
    ["rename", (l: Ledger) => l.rename("solo", "alone")],
    ["delete", (l: Ledger) => l.remove("solo")],
  ])("%s: the column ignores clicks until it is done", async (command, start) => {
    const { it: l } = await ledger();
    held.set(command, []);
    const done = start(l);
    expect(busy(l)).toEqual(["solo"]);
    await l.click("solo", "skills", "x");
    await tick();
    release(command);
    await done;
    expect(writes().filter((w) => w.startsWith("edit"))).toEqual([]);
    expect(busy(l)).toEqual([]);
  });

  it("is free again after a refusal", async () => {
    const { it: l } = await ledger();
    failures.set("delete", "no");
    await l.remove("solo");
    expect(busy(l)).toEqual([]);
  });

  it("rename to the same name writes nothing", async () => {
    const { it: l } = await ledger();
    expect(await l.rename("solo", "solo")).toBe(true);
    expect(log).toEqual([]);
  });
});

describe("quitting", () => {
  /** Whether `done` has resolved, and to what. */
  async function answered(done: Promise<boolean>): Promise<boolean | "waiting"> {
    await tick();
    return Promise.race([done, Promise.resolve("waiting" as const)]);
  }

  it("is free at once with nothing queued, also while a read hangs", async () => {
    const { it: l } = await ledger();
    held.set("library", []);
    void l.reload();
    expect(await answered(l.close())).toBe(true);
    release("library");
  });

  it("waits for every queued write, and not for a read after them", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    held.set("new", []);
    void l.click("solo", "skills", "x");
    void l.create("fresh");
    const done = l.close();
    expect(await answered(done)).toBe("waiting");
    release("edit");
    expect(await answered(done)).toBe("waiting");
    held.set("library", []);
    release("new");
    expect(await answered(done)).toBe(true);
    expect(log).toEqual(["edit solo --add skills:x", "new fresh"]);
  });

  it("writes a tick made just before the quit", async () => {
    stock.db = "library";
    const said: boolean[] = [];
    const { it: l } = await ledger({ unsaved: (any) => said.push(any) });
    held.set("library", []);
    const ticked = l.click("solo", "mcp", "db");
    expect(said).toEqual([true]);
    const done = l.close();
    expect(await answered(done)).toBe("waiting");
    const waiting = held.get("library")!;
    held.delete("library");
    waiting.forEach((go) => go());
    expect(await answered(done)).toBe(true);
    await ticked;
    expect(writes()).toEqual(["edit solo --add mcp:db"]);
    expect(said).toEqual([true, false]);
  });

  it("writes a tick made while another write holds the quit", async () => {
    stock.db = "library";
    const { it: l } = await ledger();
    held.set("edit", []);
    void l.click("solo", "skills", "x");
    void l.click("solo", "mcp", "db");
    const done = l.close();
    await tick();
    release("edit");
    await tick();
    release("edit");
    expect(await answered(done)).toBe(true);
    expect(writes()).toEqual(["edit solo --add skills:x", "edit solo --add mcp:db"]);
  });

  it("stays open when the library can't be read for a tick", async () => {
    const { it: l, status } = await ledger();
    failures.set("library", "boom");
    void l.click("solo", "mcp", "db");
    expect(await l.close()).toBe(false);
    expect(status).toEqual([["error", "boom"]]);
    failures.clear();
    expect(await l.create("again")).toBe(true);
  });

  it("drops a tick that needs a dialog, without opening it", async () => {
    stock = { db: "library", "db-from-solo": "mine" };
    const chooseSettings = vi.fn<Hooks["chooseSettings"]>();
    const { it: l } = await ledger({ chooseSettings });
    void l.click("solo", "mcp", "db");
    expect(await l.close()).toBe(true);
    await tick();
    expect(chooseSettings).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("is not held by an open dialog", async () => {
    stock = { db: "library", "db-from-solo": "mine" };
    const said: boolean[] = [];
    const { it: l } = await ledger({ chooseSettings: () => new Promise(() => {}), unsaved: (any) => said.push(any) });
    void l.click("solo", "mcp", "db");
    await tick();
    expect(said).toEqual([true, false]);
    expect(await answered(l.close())).toBe(true);
  });

  it("takes no new edit from then on, not even one a dialog was holding", async () => {
    let answer!: () => void;
    stock = { db: "library", "db-from-solo": "mine" };
    const { it: l } = await ledger({ chooseSettings: (_t, _s, choices) => new Promise((done) => (answer = () => done(choices[0]))) });
    held.set("edit", []);
    const asked = l.click("solo", "mcp", "db");
    await tick();
    void l.click("solo", "skills", "x");
    const done = l.close();
    answer();
    await asked;
    await l.click("solo", "skills", "y");
    expect(await l.create("fresh")).toBe(false);
    expect(await l.rename("solo", "alone")).toBe(false);
    expect(await l.remove("web")).toBe(false);
    await tick();
    release("edit");
    expect(await done).toBe(true);
    await l.click("solo", "skills", "y");
    expect(writes()).toEqual(["edit solo --add skills:x"]);
  });

  it("says so when a write failed, shows the truth and takes edits again", async () => {
    const { it: l, status } = await ledger();
    held.set("edit", []);
    failures.set("edit", "suit 'solo' changed");
    void l.click("solo", "skills", "x");
    void l.create("fresh");
    const done = l.close();
    await tick();
    release("edit");
    expect(await done).toBe(false);
    expect(status).toEqual([["error", "suit 'solo' changed"]]);
    expect(writes()).toEqual(["edit solo --add skills:x", "new fresh"]);
    await l.reload();
    expect(log.slice(-2)).toEqual(["library", "list"]);
    expect(await l.create("again")).toBe(true);
    expect(await l.close()).toBe(true);
  });

  it("does not count a write that failed before", async () => {
    const { it: l } = await ledger();
    failures.set("edit", "no");
    await l.click("solo", "skills", "x");
    failures.clear();
    held.set("edit", []);
    void l.click("solo", "skills", "x");
    const done = l.close();
    await tick();
    release("edit");
    expect(await done).toBe(true);
  });

  it("keeps the CLI notes from covering the saving line", async () => {
    const { it: l, status } = await ledger();
    held.set("edit", []);
    notes = ["a note"];
    void l.click("solo", "skills", "x");
    const done = l.close();
    await tick();
    release("edit");
    await done;
    expect(status).toEqual([]);
  });

  it("reports unsaved writes before the first starts, until the last is written", async () => {
    const said: [boolean, string[]][] = [];
    const { it: l } = await ledger({ unsaved: (any) => said.push([any, writes()]) });
    held.set("edit", []);
    const first = l.click("solo", "skills", "x");
    const second = l.click("solo", "skills", "y");
    expect(said).toEqual([[true, []]]);
    await tick();
    release("edit");
    await first;
    await tick();
    release("edit");
    await second;
    expect(said).toEqual([[true, []], [false, ["edit solo --add skills:x", "edit solo --add skills:y"]]]);
  });
});

describe("after a quit that did not go through", () => {
  it("reads again, so no write's answer is left unread", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    void l.click("solo", "skills", "x");
    l.type(["note", "skills:x"], "words");
    failures.set("note", new Error("no room") as unknown as string);
    const quit = l.close();
    await tick();
    release("edit");
    expect(await quit).toBe(false);
    await l.idle();
    expect(log.slice(-2)).toEqual(["library", "list"]);
  });

  it("does not take a tick that threw for a written one", async () => {
    const { it: l, status } = await ledger();
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (args, text) => (args[0] === "library" ? {} : usual(args, text)));
    const ticked = l.click("solo", "mcp", "db");
    const quit = l.close();
    await ticked;
    expect(await quit).toBe(false);
    expect(status.at(-1)?.[0]).toBe("error");
  });
});

describe("the state of a suit", () => {
  it("is not known when the last read failed", async () => {
    const { it: l } = await ledger();
    expect(l.stateOf("web")).toBe("current");
    expect(l.stateOf("nosuch")).toBeUndefined();
    failures.set("list", "no");
    await l.reload();
    expect(l.stateOf("web")).toBeUndefined();
    failures.delete("list");
    await l.reload();
    expect(l.stateOf("web")).toBe("current");
  });
});

describe("drafts", () => {
  const NOTE = ["note", "skills:x"];
  const sent = () => log.filter((line) => line.startsWith("note") || line.startsWith("describe") || line.startsWith("rename"));

  it("holds a quit from the first keystroke, and writes what was typed", async () => {
    const said: boolean[] = [];
    const { it: l } = await ledger({ unsaved: (any) => said.push(any) });
    l.type(NOTE, "h");
    l.type(NOTE, "hello");
    expect(said).toEqual([true]);
    expect(sent()).toEqual([]);
    expect(await l.close()).toBe(true);
    expect(sent()).toEqual(["note skills:x <hello"]);
    expect(said).toEqual([true, false]);
  });

  it("is written on leave and gone afterwards", async () => {
    const { it: l } = await ledger();
    l.type(NOTE, "kept");
    expect(l.draft(NOTE)).toBe("kept");
    expect(await l.save(NOTE)).toBe(true);
    expect(sent()).toEqual(["note skills:x <kept"]);
    expect(l.draft(NOTE)).toBeUndefined();
    expect(await l.save(NOTE)).toBe(true);
    expect(sent()).toHaveLength(1);
  });

  it("keeps the text of a failed write, says so, and keeps the app open", async () => {
    const said: boolean[] = [];
    const { it: l, status } = await ledger({ unsaved: (any) => said.push(any) });
    failures.set("note", "disk full");
    l.type(NOTE, "precious");
    expect(await l.save(NOTE)).toBe(false);
    expect(l.draft(NOTE)).toBe("precious");
    expect(status).toEqual([["error", "Not saved: disk full"]]);
    expect(await l.close()).toBe(false);
    expect(said).toEqual([true]);
    failures.clear();
    expect(await l.close()).toBe(true);
    expect(l.draft(NOTE)).toBeUndefined();
  });

  it("stays unsaved when more is typed while it is being written", async () => {
    const { it: l } = await ledger();
    held.set("note", []);
    l.type(NOTE, "one");
    const saved = l.save(NOTE);
    await tick();
    l.type(NOTE, "one two");
    release("note");
    expect(await saved).toBe(true);
    expect(l.draft(NOTE)).toBe("one two");
  });

  it("writes what was typed while a quit was saving", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    held.set("note", []);
    l.type(NOTE, "one");
    void l.click("solo", "skills", "x");
    const done = l.close();
    await tick();
    release("edit");
    await tick();
    await tick();
    l.type(NOTE, "one two");
    l.type(["describe", "solo"], "new");
    release("note");
    await tick();
    await tick();
    release("note");
    held.clear();
    expect(await done).toBe(true);
    expect(sent()).toContain("note skills:x <one two");
    expect(sent()).toContain("describe solo <new");
  });

  it("goes with a renamed suit, typed before or after the rename is written", async () => {
    const changes: (string | undefined)[] = [];
    let l!: Ledger;
    ({ it: l } = await ledger({ changed: () => changes.push(l?.draft(["describe", "solo"])) }));
    held.set("rename", []);
    l.type(["describe", "solo"], "a");
    const renamed = l.rename("solo", "alone");
    const saved = l.save(["describe", "solo"]);
    await tick();
    release("rename");
    await renamed;
    await saved;
    expect(sent()).toEqual(["rename solo alone", "describe alone <a"]);
  });

  it("goes with a deleted suit, and can be discarded", async () => {
    const { it: l } = await ledger();
    l.type(["describe", "solo"], "a");
    l.type(NOTE, "b");
    await l.remove("solo");
    l.discard(NOTE);
    expect(await l.close()).toBe(true);
    expect(sent()).toEqual([]);
  });

  const DESC = ["describe", "solo"];

  it("goes to the new name when typed after the rename is written and before it is read", async () => {
    const { it: l } = await ledger();
    held.set("library", []);
    const renamed = l.rename("solo", "alone");
    await tick();
    expect(l.renamedTo("solo")).toBe("alone");
    l.type(DESC, "late");
    release("library");
    held.clear();
    await renamed;
    expect(await l.close()).toBe(true);
    expect(sent()).toEqual(["rename solo alone", "describe alone <late"]);
  });

  it("goes to the new name when typed during Saving…, where nothing is read", async () => {
    const { it: l } = await ledger();
    held.set("rename", []);
    held.set("note", []);
    l.type(NOTE, "n");
    void l.rename("solo", "alone");
    const done = l.close();
    await tick();
    release("rename");
    await tick();
    l.type(DESC, "late");
    release("note");
    held.clear();
    expect(await done).toBe(true);
    expect(sent()).toContain("describe alone <late");
    expect(sent()).not.toContain("describe solo <late");
  });

  it("goes to the new name while the reads after renames fail, and stops once one succeeds", async () => {
    const { it: l } = await ledger();
    failures.set("library", "no");
    await l.rename("solo", "alone");
    await l.rename("alone", "lone");
    expect(l.renamedTo("solo")).toBe("lone");
    l.type(DESC, "late");
    expect(await l.save(DESC)).toBe(true);
    expect(sent().at(-1)).toBe("describe lone <late");
    failures.clear();
    await l.reload();
    expect(l.renamedTo("solo")).toBeUndefined();
  });

  it("lets a name be used again after its suit was renamed away", async () => {
    const { it: l } = await ledger();
    failures.set("library", "no");
    await l.rename("solo", "alone");
    await l.create("solo");
    expect(l.renamedTo("solo")).toBeUndefined();
    await l.rename("alone", "solo");
    expect([l.renamedTo("alone"), l.renamedTo("solo")]).toEqual(["solo", undefined]);
  });

  it("takes no draft for a deleted suit while the grid still shows it", async () => {
    const { it: l } = await ledger();
    held.set("library", []);
    const removed = l.remove("solo");
    await tick();
    l.type(DESC, "too late");
    expect(l.draft(DESC)).toBeUndefined();
    release("library");
    held.clear();
    await removed;
    expect(await l.close()).toBe(true);
    expect(sent()).toEqual([]);
  });

  it("takes no draft under either name of a suit renamed and then deleted, unread", async () => {
    const { it: l } = await ledger();
    failures.set("library", "no");
    await l.rename("solo", "alone");
    await l.remove("alone");
    l.type(DESC, "a");
    l.type(["describe", "alone"], "b");
    expect(await l.close()).toBe(true);
    expect(sent()).toEqual(["rename solo alone"]);
  });

  it("is not dropped by the write of a draft that was discarded", async () => {
    const { it: l } = await ledger();
    held.set("note", []);
    l.type(NOTE, "same");
    const saved = l.save(NOTE);
    await tick();
    l.discard(NOTE);
    l.type(NOTE, "new");
    release("note");
    await saved;
    expect(l.draft(NOTE)).toBe("new");
  });
});

describe("delete from library", () => {
  it("drops the unwritten note and takes no new one until a read shows it gone", async () => {
    const ledger = new Ledger({ changed: () => {}, status: () => {}, chooseDonor: async () => undefined, chooseSettings: async () => undefined, unsaved: () => {} });
    await ledger.reload();
    ledger.type(["note", "skills:x"], "text");
    held.set("library", []);
    const removed = ledger.removeItem("skills:x");
    await tick();
    release("library"); // the remove; the read after it is now held
    await tick();
    ledger.type(["note", "skills:x"], "more");
    expect(ledger.draft(["note", "skills:x"])).toBeUndefined();
    const waiting = held.get("library")!;
    held.delete("library");
    waiting.forEach((go) => go());
    await expect(removed).resolves.toBe(true);
    expect(log).toContain("library remove skills:x");
    expect(log.filter((l) => l.startsWith("note "))).toEqual([]);
  });
});

describe("sending a review's answers", () => {
  const input = '{"fingerprint":"f","answers":{}}';
  const reply = (value: () => unknown) => {
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (args, text) => {
      if (args[0] !== "review") return usual(args, text);
      log.push(`${args.join(" ")} <${text}`);
      await new Promise<void>((go) => held.set("review", [go]));
      return value();
    });
  };

  it("is a write: a quit waits for it, and the grid is read after", async () => {
    const unsaved: boolean[] = [];
    const { it: l } = await ledger({ unsaved: (any) => unsaved.push(any) });
    reply(() => ({ state: "updated" }));
    const sent = l.answerReview("web", input);
    await tick();
    expect(unsaved).toEqual([true]);
    let quit: boolean | undefined;
    void l.close().then((saved) => (quit = saved));
    await tick();
    expect(quit).toBeUndefined();
    release("review");
    await expect(sent).resolves.toEqual({ state: "updated" });
    await tick();
    expect(quit).toBe(true);
    expect(log).toEqual([`review web --answer <${input}`]);
  });

  it("reads the library again when it stays open", async () => {
    const { it: l } = await ledger();
    reply(() => ({ state: "updated" }));
    const sent = l.answerReview("web", input);
    await tick();
    release("review");
    await sent;
    expect(log).toEqual([`review web --answer <${input}`, "library", "list"]);
  });

  it.each(["changed", "refused"])("keeps the app open when the answer is `%s`", async (state) => {
    const { it: l, status } = await ledger();
    reply(() => ({ state }));
    const sent = l.answerReview("web", input);
    await tick();
    const quit = l.close();
    release("review");
    await sent;
    expect(await quit).toBe(false);
    expect(status).toEqual([["error", "The review did not go through, so Strongsuit stayed open."]]);
  });

  it("passes an error on, and keeps the app open if it was quitting", async () => {
    const { it: l, status } = await ledger();
    reply(() => {
      throw new Error("in a suit session");
    });
    const sent = l.answerReview("web", input);
    const failed = expect(sent).rejects.toThrow("in a suit session");
    await tick();
    const quit = l.close();
    release("review");
    await failed;
    expect(await quit).toBe(false);
    expect(status).toEqual([["error", "in a suit session"]]);
  });

  it("is not taken once the app is quitting", async () => {
    const { it: l } = await ledger();
    void l.close();
    await expect(l.answerReview("web", input)).rejects.toThrow("quitting");
    expect(log).toEqual([]);
  });

  it("`idle` comes after the writes queued before it", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    void l.click("web", "skills", "y");
    let idle = false;
    void l.idle().then(() => (idle = true));
    await tick();
    expect(idle).toBe(false);
    release("edit");
    await tick();
    await tick();
    expect(idle).toBe(true);
  });
});
