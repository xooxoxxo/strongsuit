import { describe, expect, it } from "vitest";
import { describeEntry, groups, type PlanEntry, type ReviewPlanJson, ReviewState } from "./review-state";

const entry = (key: string, more: Partial<PlanEntry> = {}): PlanEntry => ({
  key,
  type: key.startsWith("mcp:") ? "mcp" : key.startsWith("hook:") ? "hook" : key === "permissions" ? "permissions" : "file",
  change: "new",
  risk: "orange",
  reason: "r",
  text: `text of ${key}`,
  optional: true,
  ...more,
});

const plan = (more: Partial<ReviewPlanJson> = {}): ReviewPlanJson => ({
  state: "ok",
  suit: "web",
  origin: "local",
  fingerprint: "f1",
  parentsFirst: [],
  waiting: [entry("mcp:one"), entry("hook:h1")],
  automatic: [entry("skills:a", { hasScripts: true })],
  blockers: [],
  leftOut: [],
  warnings: [],
  ...more,
});

function ready(p = plan(), suit = "web"): ReviewState {
  const state = new ReviewState(suit);
  state.planned(state.begin(), p);
  return state;
}

const answer = (state: ReviewState, key: string, yes: boolean): void => {
  state.select(key);
  state.answer(key, yes);
};

const sent = (state: ReviewState) => JSON.parse(state.finish()!.input) as { fingerprint: string; answers: Record<string, boolean> };

const done = { state: "updated", approved: ["mcp:one"], inactive: [{ key: "hook:h1", reason: "not approved" }], warnings: [] };

describe("answers", () => {
  it("starts with none, and the first waiting entry on screen", () => {
    const state = ready();
    expect(state.ready?.answers.size).toBe(0);
    expect(state.ready?.selected).toBe("mcp:one");
    expect(state.remaining()).toBe(2);
    expect(state.canFinish()).toBe(false);
  });

  it("cannot finish with one unanswered", () => {
    const state = ready();
    answer(state, "mcp:one", true);
    expect(state.remaining()).toBe(1);
    expect(state.canFinish()).toBe(false);
    expect(state.finish()).toBeUndefined();
    expect(state.phase.name).toBe("ready");
  });

  it("sends the plan's fingerprint and exactly its waiting keys, once", () => {
    const state = ready();
    answer(state, "mcp:one", true);
    answer(state, "hook:h1", false);
    expect(state.canFinish()).toBe(true);
    const first = state.finish();
    expect(first).toEqual({ suit: "web", input: JSON.stringify({ fingerprint: "f1", answers: { "mcp:one": true, "hook:h1": false } }) });
    // A double click.
    expect(state.finish()).toBeUndefined();
    expect(state.busy).toBe(true);
  });

  it("takes an answer only for the entry whose text is on screen", () => {
    const state = ready();
    state.answer("hook:h1", true);
    expect(state.remaining()).toBe(2);
  });

  it("takes none for an automatic entry or an unknown key", () => {
    const state = ready();
    answer(state, "skills:a", true);
    answer(state, "mcp:nope", true);
    expect(state.ready?.answers.size).toBe(0);
  });

  it("can change an answer", () => {
    const state = ready();
    answer(state, "mcp:one", true);
    answer(state, "mcp:one", false);
    answer(state, "hook:h1", true);
    expect(sent(state).answers).toEqual({ "mcp:one": false, "hook:h1": true });
  });

  it("takes nothing while the answers are on their way", () => {
    const state = ready();
    answer(state, "mcp:one", true);
    answer(state, "hook:h1", true);
    state.finish();
    state.select("mcp:one");
    state.answer("mcp:one", false);
    expect(state.close()).toBe(false);
    expect(state.phase.name).toBe("sending");
  });

  it("can finish at once when nothing waits", () => {
    const state = ready(plan({ waiting: [] }));
    expect(state.ready?.selected).toBe("skills:a");
    expect(state.canFinish()).toBe(true);
    expect(sent(state).answers).toEqual({});
  });
});

describe("Don't approve", () => {
  const stuck = plan({ waiting: [entry("mcp:one"), entry("permissions", { optional: false })] });

  it("ends the review, unchanged, with nothing to send", () => {
    const state = ready(stuck);
    answer(state, "permissions", false);
    expect(state.phase).toMatchObject({ name: "declined", key: "permissions" });
    expect(state.finish()).toBeUndefined();
    expect(state.canFinish()).toBe(false);
    expect(state.next()).toBe(false);
  });

  it("an approval there is an answer like any other", () => {
    const state = ready(stuck);
    answer(state, "permissions", true);
    answer(state, "mcp:one", false);
    expect(sent(state).answers).toEqual({ "mcp:one": false, permissions: true });
  });
});

describe("blockers", () => {
  it("leave nothing to answer and nothing to finish", () => {
    const state = ready(plan({ waiting: [entry("mcp:one")], blockers: [{ key: "hook:x", reason: "a password" }] }));
    expect(state.blocked).toBe(true);
    answer(state, "mcp:one", true);
    expect(state.ready?.answers.size).toBe(0);
    expect(state.canFinish()).toBe(false);
    expect(state.finish()).toBeUndefined();
  });
});

describe("a changed plan", () => {
  function changed(): ReviewState {
    const state = ready();
    answer(state, "mcp:one", true);
    answer(state, "hook:h1", true);
    state.finish();
    expect(state.answered({ state: "changed", message: "list it again" })).toBe("plan");
    return state;
  }

  it("is read again, and says why", () => {
    const state = changed();
    expect(state.phase.name).toBe("planning");
    expect(state.notice).toContain("list it again");
    expect(state.notice).toContain("dropped");
  });

  it("drops every answer, also for keys that stayed", () => {
    const state = changed();
    state.planned(state.begin(), plan({ fingerprint: "f2" }));
    expect(state.ready?.answers.size).toBe(0);
    expect(state.canFinish()).toBe(false);
    answer(state, "mcp:one", true);
    answer(state, "hook:h1", true);
    expect(sent(state).fingerprint).toBe("f2");
  });
});

describe("late results", () => {
  it("are dropped after the screen is left", () => {
    const state = new ReviewState("web");
    const token = state.begin();
    expect(state.close()).toBe(true);
    expect(state.planned(token, plan())).toBe("ignored");
    state.failed(token, "cancelled");
    state.progress(token, 1, 2);
    expect(state.phase.name).toBe("planning");
  });

  it("are dropped when a newer plan was asked for", () => {
    const state = new ReviewState("web");
    const old = state.begin();
    const token = state.begin();
    expect(state.planned(old, plan({ fingerprint: "old" }))).toBe("ignored");
    expect(state.planned(token, plan({ fingerprint: "new" }))).toBe("shown");
    expect(state.ready?.plan.fingerprint).toBe("new");
  });

  it("an answer after the screen is left is ignored", () => {
    const state = ready(plan({ waiting: [] }));
    state.close();
    state.finish();
    expect(state.answered(done)).toBe("ignored");
  });
});

describe("what comes back", () => {
  function finished(value: unknown): ReviewState {
    const state = ready();
    answer(state, "mcp:one", true);
    answer(state, "hook:h1", false);
    state.finish();
    state.answered(value);
    return state;
  }

  it("lists what was approved, without what was left out after all", () => {
    const state = finished({ ...done, approved: ["mcp:one", "hook:h1"] });
    expect(state.phase).toMatchObject({ name: "done", approved: [{ key: "mcp:one" }], automatic: [{ key: "skills:a" }], leftOut: done.inactive });
  });

  it("shows why a suit was refused", () => {
    const state = finished({ state: "refused", refused: ["hook:h1"], reasons: [{ key: "hook:h1", reason: "needs skills:a" }] });
    expect(state.phase).toMatchObject({ name: "refused", reasons: [{ key: "hook:h1", reason: "needs skills:a" }] });
  });

  it("shows an error as it is", () => {
    const state = ready(plan({ waiting: [] }));
    state.finish();
    state.sendFailed("a session wearing a suit can't approve one");
    expect(state.phase).toEqual({ name: "error", message: "a session wearing a suit can't approve one" });
  });

  it("treats an unknown document as an error, not as done", () => {
    expect(finished({ state: "what" }).phase.name).toBe("error");
    const state = new ReviewState("web");
    state.planned(state.begin(), { state: "error", message: "no suit" });
    expect(state.phase).toEqual({ name: "error", message: "no suit" });
  });
});

describe("parents first", () => {
  const child = plan({ parentsFirst: ["base", "mid"] });
  const parent = (suit: string, parentsFirst: string[] = []) => plan({ suit, parentsFirst, waiting: [], automatic: [] });

  function finish(state: ReviewState): void {
    state.finish();
    state.answered({ state: "updated", approved: [], inactive: [], warnings: [] });
  }

  it("reviews them in order, then plans the suit again", () => {
    const state = new ReviewState("web");
    const asked: string[] = [state.suit];
    expect(state.planned(state.begin(), child)).toBe("plan");
    asked.push(state.suit);
    // Nothing of the child's plan is on screen or can be answered.
    expect(state.phase.name).toBe("planning");
    expect(state.planned(state.begin(), parent("base"))).toBe("shown");
    finish(state);
    expect(state.upcoming).toBe("web");
    expect(state.next()).toBe(true);
    asked.push(state.suit);
    // `base` is still listed (it may not be current), and is not asked about twice.
    expect(state.planned(state.begin(), child)).toBe("plan");
    asked.push(state.suit);
    expect(state.planned(state.begin(), parent("mid", ["base"]))).toBe("shown");
    finish(state);
    state.next();
    asked.push(state.suit);
    expect(state.planned(state.begin(), child)).toBe("shown");
    expect(asked).toEqual(["web", "base", "web", "mid", "web"]);
    expect(state.upcoming).toBeUndefined();
  });

  it("stops at a parent that is not approved", () => {
    const state = new ReviewState("web");
    state.planned(state.begin(), child);
    state.planned(state.begin(), plan({ suit: "base", waiting: [entry("permissions", { optional: false })] }));
    answer(state, "permissions", false);
    expect(state.phase.name).toBe("declined");
    expect(state.next()).toBe(false);
  });
});

describe("what is listed", () => {
  it("puts MCP servers, hooks and permissions first, then other changes, then the automatic ones", () => {
    const listed = groups(
      plan({ waiting: [entry("skills:remote"), entry("mcp:one"), entry("manifest", { type: "manifest" }), entry("hook:h"), entry("permissions")] }),
    );
    expect(listed.map((g) => [g.title, g.entries.map((e) => e.key)])).toEqual([
      ["MCP servers, hooks and permissions", ["mcp:one", "hook:h", "permissions"]],
      ["Other changes", ["skills:remote", "manifest"]],
      ["Approved automatically", ["skills:a"]],
    ]);
  });

  it("leaves out an empty group", () => {
    expect(groups(plan({ automatic: [] })).map((g) => g.title)).toEqual(["MCP servers, hooks and permissions"]);
  });

  it("names every entry, with hidden characters spelled out", () => {
    expect(describeEntry(entry("mcp:a\u202eb"))).toEqual({ word: "MCP server", name: "a\\u202eb" });
    expect(describeEntry(entry("commands:go"))).toEqual({ word: "Command", name: "/go" });
    expect(describeEntry(entry("hook:ab12"))).toEqual({ word: "Hook", name: "ab12" });
    expect(describeEntry(entry("xhook:claude:s.0", { type: "xhook" }))).toEqual({ word: "Native hook", name: "claude:s.0" });
    expect(describeEntry(entry("x:codex", { type: "x" }))).toEqual({ word: "Settings for one tool", name: "codex" });
    expect(describeEntry(entry("permissions"))).toEqual({ word: "Permissions", name: "Permissions" });
    expect(describeEntry(entry("manifest", { type: "manifest" }))).toEqual({ word: "Suit", name: "Extends and model" });
  });
});
