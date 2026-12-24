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
    confirmForget: async () => true,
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

describe("an mcp add with no donor", () => {
  const message = "No other suit defines the mcp server “db”, so there is nothing to copy it from.";

  it("is not queued on a double click of the only definition", async () => {
    const { it: l, status } = await ledger();
    held.set("edit", []);
    const first = l.click("base", "mcp", "db");
    await tick(); // the confirm has been answered
    const second = l.click("base", "mcp", "db");
    await tick();
    expect(cellOf(l, "base", "mcp", "db")).toBe("none");
    expect(status).toEqual([["error", message]]);
    release("edit");
    await Promise.all([first, second]);
    expect(writes()).toEqual(["edit base --remove mcp:db"]);
  });
});

describe("removing the last definition of an mcp server", () => {
  it("asks first, and a no writes nothing", async () => {
    const confirmForget = vi.fn<Hooks["confirmForget"]>().mockResolvedValue(false);
    const { it: l } = await ledger({ confirmForget });
    await l.click("base", "mcp", "db");
    expect(confirmForget).toHaveBeenCalledWith("base", "db");
    expect(log).toEqual([]);
    expect(cellOf(l, "base", "mcp", "db")).toBe("own");
    confirmForget.mockResolvedValue(true);
    await l.click("base", "mcp", "db");
    expect(writes()).toEqual(["edit base --remove mcp:db"]);
  });

  it("does not ask when another suit defines it, or for a skill", async () => {
    own.solo = ["mcp:db"];
    const confirmForget = vi.fn<Hooks["confirmForget"]>();
    const { it: l } = await ledger({ confirmForget });
    await l.click("base", "mcp", "db");
    await l.click("base", "skills", "x");
    expect(confirmForget).not.toHaveBeenCalled();
    expect(writes()).toEqual(["edit base --remove mcp:db", "edit base --remove skills:x"]);
  });

  it("does not count a copy that is not written yet", async () => {
    const confirmForget = vi.fn<Hooks["confirmForget"]>().mockResolvedValue(false);
    const { it: l } = await ledger({ confirmForget });
    held.set("edit", []);
    const copy = l.click("solo", "mcp", "db");
    await l.click("base", "mcp", "db");
    expect(confirmForget).toHaveBeenCalledTimes(1);
    await tick();
    release("edit");
    await copy;
  });

  it("does not count a suit that is queued for deletion", async () => {
    own.solo = ["mcp:db"];
    const confirmForget = vi.fn<Hooks["confirmForget"]>().mockResolvedValue(false);
    const { it: l } = await ledger({ confirmForget });
    const gone = l.remove("solo");
    await l.click("base", "mcp", "db");
    expect(confirmForget).toHaveBeenCalledTimes(1);
    await gone;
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

describe("the mcp servers only one suit defines", () => {
  it("names them, and not the ones another suit keeps", async () => {
    const { it: l } = await ledger();
    expect(l.onlyIn("base")).toEqual(["db"]);
    expect(l.onlyIn("web")).toEqual([]); // inherited, not defined there
    expect(l.onlyIn("solo")).toEqual([]);
    own.solo = ["mcp:db"];
    await l.reload();
    expect(l.onlyIn("base")).toEqual([]);
  });

  it("does not count a copy that is not written yet", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    const copy = l.click("solo", "mcp", "db");
    expect(l.onlyIn("base")).toEqual(["db"]);
    await tick();
    release("edit");
    await copy;
    expect(l.onlyIn("base")).toEqual([]);
  });

  it("names a server still being copied into the suit once its source is going", async () => {
    const { it: l } = await ledger();
    held.set("edit", []);
    const copy = l.click("solo", "mcp", "db");
    const untick = l.click("base", "mcp", "db");
    await tick();
    expect(l.onlyIn("solo")).toEqual(["db"]);
    for (let i = 0; i < 2; i++) {
      release("edit");
      await tick();
    }
    await Promise.all([copy, untick]);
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

  it("takes no new edit from then on, not even one a dialog was holding", async () => {
    let answer!: (yes: boolean) => void;
    const { it: l } = await ledger({ confirmForget: () => new Promise((done) => (answer = done)) });
    held.set("edit", []);
    const asked = l.click("base", "mcp", "db");
    void l.click("solo", "skills", "x");
    const done = l.close();
    answer(true);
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
    const ledger = new Ledger({ changed: () => {}, status: () => {}, chooseDonor: async () => undefined, confirmForget: async () => true, unsaved: () => {} });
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
