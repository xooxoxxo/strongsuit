import { beforeEach, describe, expect, it, vi } from "vitest";
import { type JobDone, type JobProgress } from "./api";
import { FakeNode, fakeDocument } from "./dom.fake";
import { type ReviewDeps, ReviewScreen } from "./review";
import { type PlanEntry, type ReviewPlanJson } from "./review-state";

vi.stubGlobal("document", fakeDocument);

const entry = (key: string, more: Partial<PlanEntry> = {}): PlanEntry => ({
  key,
  type: key.startsWith("mcp:") ? "mcp" : key === "permissions" ? "permissions" : "file",
  change: "new",
  risk: "orange",
  reason: `why ${key}`,
  text: `server: "${key}"\n  run --all`,
  optional: true,
  ...more,
});

const plan = (more: Partial<ReviewPlanJson> = {}): ReviewPlanJson => ({
  state: "ok",
  suit: "web",
  origin: "local",
  fingerprint: "f1",
  parentsFirst: [],
  waiting: [entry("mcp:one"), entry("permissions", { optional: false })],
  automatic: [entry("skills:a", { hasScripts: true, text: "--- run.sh\n| rm -rf ./x" })],
  blockers: [],
  leftOut: [],
  warnings: [],
  ...more,
});

let host: FakeNode;
let screen: ReviewScreen;
let started: string[];
let cancelled: number[];
let jobs: Map<number, (event: JobDone) => void>;
let progress: Map<number, (event: JobProgress) => void>;
let sent: [string, string][];
let reply: { resolve(value: unknown): void; reject(error: Error): void };
let closed: string[];
let startGate: Promise<void>;
let now: number;
let state: ReturnType<ReviewDeps["stateOf"]>;
let asked: number;
let answering: boolean;
let leaving: (yes: boolean) => void;

const tick = () => new Promise((done) => setTimeout(done, 0));

beforeEach(() => {
  host = new FakeNode("SECTION");
  host.root = true;
  [started, cancelled, sent, closed] = [[], [], [], []];
  jobs = new Map();
  progress = new Map();
  startGate = Promise.resolve();
  [now, asked, state, answering] = [1000, 0, "current", false];
  const deps: ReviewDeps = {
    settled: async () => {},
    start: async (suit) => {
      started.push(suit);
      const id = started.length;
      await startGate;
      return id;
    },
    progress: (id, run) => void progress.set(id, run),
    done: (id, run) => void jobs.set(id, run),
    cancel: async (id) => void cancelled.push(id),
    send: (suit, input) => {
      sent.push([suit, input]);
      return new Promise((resolve, reject) => (reply = { resolve, reject }));
    },
    stateOf: () => state,
    now: () => now,
    confirmLeave: () => {
      asked++;
      return new Promise((resolve) => (leaving = resolve));
    },
    answering: (any) => void (answering = any),
    opened: () => {},
    closed: (suit) => void closed.push(suit),
    sent: () => {},
  };
  screen = new ReviewScreen(host as unknown as HTMLElement, deps);
  fakeDocument.activeElement = null;
});

async function finishJob(id: number, value: unknown): Promise<void> {
  jobs.get(id)!({ id, value });
  await tick();
}

async function open(value = plan()): Promise<void> {
  screen.open("web");
  await tick();
  await finishJob(started.length, value);
}

const textOf = (node: FakeNode): string => (node.nodeName === "#text" ? node.data : node.childNodes.map(textOf).join(""));
const shown = () => textOf(host);
const buttons = () => host.all().filter((n) => n.nodeName === "BUTTON");
const button = (words: string) => buttons().find((n) => textOf(n) === words);
const row = (key: string) => buttons().find((n) => n.getAttribute("data-action") === "entry" && n.getAttribute("data-name") === key)!;
const fire = (type: string, target: FakeNode, more: object = {}) =>
  screen.on({ type, target, preventDefault: () => {}, ...more } as unknown as Event);
/** As a browser: a disabled button gets no click. */
const click = (node: FakeNode) => {
  // Longer than a double click after whatever was drawn last.
  now += 1000;
  if (!node.hasAttribute("disabled")) fire("click", node, { detail: 1 });
};
const press = (words: string) => click(button(words)!);
const texts = () => host.all().filter((n) => n.nodeName === "PRE").map(textOf);

function answerAll(): void {
  press("Approve");
  click(row("permissions"));
  press("Approve");
}

describe("the plan", () => {
  it("shows the opening sentence, progress and Cancel while it is made", async () => {
    screen.open("web");
    await tick();
    expect(shown()).toContain("Skills and MCP servers can run commands on your Mac. Strongsuit only starts this suit after you approve what is in it.");
    expect(started).toEqual(["web"]);
    progress.get(1)!({ id: 1, read: 2, total: 5 });
    expect(shown()).toContain("2 of 5");
    press("Cancel");
    expect(cancelled).toEqual([1]);
    expect(screen.isOpen).toBe(false);
    expect(closed).toEqual(["web"]);
  });

  it("drops a result that comes after the screen is left, also for a second review", async () => {
    screen.open("web");
    await tick();
    screen.leave();
    screen.open("other");
    await tick();
    await finishJob(1, plan({ waiting: [entry("mcp:stale")] }));
    expect(shown()).not.toContain("stale");
    expect(shown()).toContain("Reading other");
  });

  it("cancels a job whose id arrives after the screen was left", async () => {
    let go!: () => void;
    startGate = new Promise((done) => (go = done));
    screen.open("web");
    await tick();
    screen.leave();
    go();
    await tick();
    expect(cancelled).toEqual([1]);
  });

  it("shows an error as it is, with a way to try again", async () => {
    screen.open("web");
    await tick();
    jobs.get(1)!({ id: 1, error: "no suit 'web'" });
    expect(shown()).toContain("no suit 'web'");
    press("Try again");
    await tick();
    expect(started).toEqual(["web", "web"]);
  });
});

describe("the entries", () => {
  it("preselects no answer and keeps Finish review off, saying how many are left", async () => {
    await open();
    expect(buttons().filter((n) => n.getAttribute("aria-pressed") === "true")).toEqual([]);
    expect(button("Finish review")!.hasAttribute("disabled")).toBe(true);
    expect(shown()).toContain("2 entries still need an answer");
    press("Approve");
    expect(shown()).toContain("1 entry still needs an answer");
    expect(button("Finish review")!.hasAttribute("disabled")).toBe(true);
    press("Finish review");
    expect(sent).toEqual([]);
  });

  it("answers Leave out or, where that can't be, Don't approve with its words beside it", async () => {
    await open();
    expect(button("Leave out")).toBeDefined();
    expect(button("Don't approve")).toBeUndefined();
    click(row("permissions"));
    expect(button("Leave out")).toBeUndefined();
    expect(button("Don't approve")).toBeDefined();
    expect(shown()).toContain("The suit stays as it was");
  });

  it("shows the whole text of each entry, the automatic ones too, with hidden characters spelled out", async () => {
    await open(plan({ waiting: [entry("mcp:one", { text: "run\u{e0041}  a\u3164\nsecond <img>" })] }));
    expect(texts()).toEqual(["run\\u{e0041}  a\\u3164\nsecond <img>"]);
    click(row("skills:a"));
    expect(texts()).toEqual(["--- run.sh\n| rm -rf ./x"]);
    expect(shown()).toContain("Contains scripts");
    expect(button("Approve")).toBeUndefined();
    expect(textOf(row("skills:a"))).toContain("New · Contains scripts");
  });

  it("shows what was there before and what is there now", async () => {
    await open(plan({ waiting: [entry("mcp:one", { change: "changed", previousText: "old start", text: "new serve" })] }));
    expect(texts()).toEqual(["old start", "new serve"]);
    expect(shown()).toMatch(/Before.*old start.*Now.*new serve/s);
  });

  it("says so when what was there before is not known", async () => {
    await open(plan({ waiting: [entry("mcp:one", { change: "changed" })] }));
    expect(shown()).toContain("What was approved before is not known");
  });

  it("notes an earlier no and an item that was left out", async () => {
    await open(plan({ waiting: [entry("mcp:one", { refusedBefore: true }), entry("mcp:two", { leftOutBefore: true })] }));
    expect(shown()).toContain("You said no to this before.");
    click(row("mcp:two"));
    expect(shown()).toContain("not in the suit now");
  });

  it("moves through the entries with the arrow keys", async () => {
    await open();
    fire("keydown", row("mcp:one"), { key: "ArrowDown" });
    expect(row("permissions").getAttribute("aria-current")).toBe("true");
    expect(fakeDocument.activeElement).toBe(row("permissions"));
  });

  it("shows blockers, left out items and warnings, and no Finish button for a blocker", async () => {
    await open(
      plan({ blockers: [{ key: "hook:x", reason: "a password written in it" }], leftOut: [{ key: "skills:gone", reason: "not in library" }], warnings: ["old snapshot"] }),
    );
    for (const words of ["hook:x", "a password written in it", "skills:gone", "not in library", "old snapshot"]) expect(shown()).toContain(words);
    expect(button("Finish review")).toBeUndefined();
    expect(button("Approve")).toBeUndefined();
    expect(texts()).toHaveLength(1);
  });
});

describe("finishing", () => {
  it("sends once, and nothing can be changed while it is on its way", async () => {
    await open();
    answerAll();
    const finish = button("Finish review")!;
    click(finish);
    fire("click", finish);
    expect(sent).toEqual([["web", '{"fingerprint":"f1","answers":{"mcp:one":true,"permissions":true}}']]);
    expect(buttons().filter((n) => !n.hasAttribute("disabled"))).toEqual([]);
    screen.leave();
    expect(screen.isOpen).toBe(true);
  });

  it("shows what was approved and left out, and that the suit is ready", async () => {
    await open();
    press("Leave out");
    click(row("permissions"));
    press("Approve");
    press("Finish review");
    reply.resolve({ state: "updated", approved: ["permissions"], inactive: [{ key: "mcp:one", reason: "not approved" }], warnings: [] });
    await tick();
    expect(shown()).toContain("web is ready");
    expect(shown()).toMatch(/Approved.*Permissions.*Left out.*mcp:one.*not approved/s);
    press("Back to library");
    expect(closed).toEqual(["web"]);
  });

  it("shows what still blocks a refused suit", async () => {
    await open();
    answerAll();
    press("Finish review");
    reply.resolve({ state: "refused", refused: ["hook:h"], reasons: [{ key: "hook:h", reason: "needs skills:a" }] });
    await tick();
    expect(shown()).toContain("web is still blocked");
    expect(shown()).toContain("needs skills:a");
  });

  it("shows the CLI's error as it is", async () => {
    await open();
    answerAll();
    press("Finish review");
    reply.reject(new Error("a session wearing a suit can't approve one"));
    await tick();
    expect(shown()).toContain("a session wearing a suit can't approve one");
  });

  it("reads a changed plan again, with no answer kept, and says why", async () => {
    await open();
    answerAll();
    press("Finish review");
    reply.resolve({ state: "changed", message: "list it again" });
    await tick();
    expect(started).toEqual(["web", "web"]);
    await finishJob(2, plan({ fingerprint: "f2" }));
    expect(shown()).toContain("your answers were dropped");
    expect(shown()).toContain("2 entries still need an answer");
    expect(buttons().filter((n) => n.getAttribute("aria-pressed") === "true")).toEqual([]);
    // Said while the new list is answered, not on what comes after.
    answerAll();
    press("Finish review");
    reply.resolve({ state: "updated", approved: [], inactive: [], warnings: [] });
    await tick();
    expect(shown()).not.toContain("your answers were dropped");
  });

  it("sends nothing after Don't approve", async () => {
    await open();
    click(row("permissions"));
    press("Don't approve");
    expect(sent).toEqual([]);
    expect(shown()).toContain("web was not approved");
    expect(shown()).toContain("The suit stays as it was");
    expect(button("Finish review")).toBeUndefined();
  });

  it("reviews a parent first and then this suit", async () => {
    await open(plan({ parentsFirst: ["base"] }));
    expect(started).toEqual(["web", "base"]);
    await finishJob(2, plan({ suit: "base", waiting: [] }));
    expect(shown()).toContain("web extends base, which is reviewed first");
    press("Finish review");
    reply.resolve({ state: "updated", approved: [], inactive: [], warnings: [] });
    await tick();
    press("Continue to review web");
    await tick();
    expect(started).toEqual(["web", "base", "web"]);
  });
});

describe("clicks that are not meant for what is on screen", () => {
  const pressed = () => buttons().filter((n) => n.getAttribute("aria-pressed") === "true");

  it("takes no answer from the second click of a double click", async () => {
    await open();
    now += 1000;
    fire("click", button("Approve")!, { detail: 2 });
    fire("click", button("Leave out")!, { detail: 3 });
    expect(pressed()).toEqual([]);
  });

  it("takes no answer right after an entry is first drawn", async () => {
    await open();
    now += 399;
    fire("click", button("Approve")!, { detail: 1 });
    expect(pressed()).toEqual([]);
    now += 1;
    fire("click", button("Approve")!, { detail: 1 });
    expect(pressed()).toHaveLength(1);
    click(row("permissions"));
    fire("click", button("Don't approve")!, { detail: 1 });
    expect(shown()).not.toContain("was not approved");
  });

  it("does not finish from a double click or right after an entry is drawn", async () => {
    await open();
    answerAll();
    now += 1000;
    fire("click", button("Finish review")!, { detail: 2 });
    click(row("mcp:one"));
    fire("click", button("Finish review")!, { detail: 1 });
    expect(sent).toEqual([]);
    press("Finish review");
    expect(sent).toHaveLength(1);
  });

  it("stops a held Enter or Space from pressing again", async () => {
    await open();
    const stopped = (key: string, repeat: boolean) => {
      const preventDefault = vi.fn();
      fire("keydown", button("Approve")!, { key, repeat, preventDefault });
      return preventDefault.mock.calls.length;
    };
    expect([stopped("Enter", true), stopped(" ", true), stopped("Enter", false), stopped(" ", false)]).toEqual([1, 1, 0, 0]);
  });
});

describe("Esc", () => {
  it("leaves at once with no answer given", async () => {
    await open();
    screen.escape();
    expect(asked).toBe(0);
    expect(screen.isOpen).toBe(false);
  });

  it("asks first with an answer given, once, and stays unless told to leave", async () => {
    await open();
    press("Approve");
    screen.escape();
    screen.escape();
    expect(asked).toBe(1);
    leaving(false);
    await tick();
    expect(screen.isOpen).toBe(true);
    expect(shown()).toContain("1 entry still needs an answer");
    screen.escape();
    expect(asked).toBe(2);
    leaving(true);
    await tick();
    expect(screen.isOpen).toBe(false);
    expect(closed).toEqual(["web"]);
  });
});

describe("the other ways out", () => {
  it("Back to library asks the same question as Esc", async () => {
    await open();
    press("Approve");
    press("Back to library");
    expect(asked).toBe(1);
    expect(screen.isOpen).toBe(true);
    leaving(true);
    await tick();
    expect(screen.isOpen).toBe(false);
  });

  it("closing the app is held while answers are given, and asks", async () => {
    await open();
    expect(await screen.mayClose()).toBe(true);
    expect(answering).toBe(false);
    press("Approve");
    expect(answering).toBe(true);
    const stays = screen.mayClose();
    leaving(false);
    expect(await stays).toBe(false);
    expect(screen.isOpen).toBe(true);
    const goes = screen.mayClose();
    leaving(true);
    expect(await goes).toBe(true);
    expect(answering).toBe(false);
  });
});

describe("the result", () => {
  async function finished(): Promise<void> {
    await open();
    answerAll();
    press("Finish review");
    reply.resolve({ state: "updated", approved: [], inactive: [], warnings: [] });
    await tick();
  }

  it("claims neither ready nor blocked when the state is not known", async () => {
    state = undefined;
    await finished();
    expect(shown()).toContain("Your answers for web were saved.");
    expect(shown()).toContain("could not read whether it is ready");
    expect(shown()).not.toContain("is ready.");
    expect(shown()).not.toContain("still blocked");
  });

  it("says that a suit is still blocked, and why", async () => {
    state = "drifted";
    await finished();
    expect(shown()).toContain("web is still blocked: changed since review.");
    expect(shown()).not.toContain("is ready.");
  });
});

describe("the Esc key", () => {
  const press = (target: object = { closest: () => null }, more: object = {}) => {
    const preventDefault = vi.fn();
    screen.escapeKey({ key: "Escape", target, preventDefault, ...more } as unknown as KeyboardEvent);
    return preventDefault.mock.calls.length;
  };

  // Else the same key press goes on to cancel the dialog it has just opened.
  it("is used up, so it cannot close the question it opens", async () => {
    await open();
    click(button("Approve")!);
    expect(press()).toBe(1);
    expect(asked).toBe(1);
  });

  it("is left to a dialog, to a held key and to whoever used it already", async () => {
    await open();
    click(button("Approve")!);
    expect([press({ closest: () => ({}) }), press(undefined, { repeat: true }), press(undefined, { defaultPrevented: true })]).toEqual([0, 0, 0]);
    expect(press(undefined, { key: "a" })).toBe(0);
    expect(asked).toBe(0);
  });
});
