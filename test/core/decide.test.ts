import { describe, expect, it, vi } from "vitest";
import { decide, isContent, lineDiff, type ItemState, type Pending } from "../../src/core/review/decide.js";
import { sha256Hex } from "../../src/core/hash.js";
import type { Permissions } from "../../src/core/manifest/permissions.js";
import type { ItemType, ReviewItemV2, RiskClass } from "../../src/core/review/plan.js";

let n = 0;
function item(risk: RiskClass, restriction = false, key?: string): ReviewItemV2 {
  const detail = `DETAIL ${risk}\nline two`;
  return {
    key: key ?? `skills:k${n++}`,
    type: risk === "red" ? "hook" : risk === "orange" ? "mcp" : "file",
    risk,
    reason: "test item",
    detail,
    hash: sha256Hex(detail),
    restriction,
  };
}

const p = (risk: RiskClass, state: ItemState = "new", restriction = false): Pending =>
  state === "changed" ? { item: item(risk, restriction), state, previousDetail: "old" } : { item: item(risk, restriction), state };

describe("decide", () => {
  it("prints the full detail before asking", async () => {
    const log: string[] = [];
    await decide([p("red")], {
      name: "s",
      origin: "remote",
      interactive: true,
      print: (l) => log.push(`print:${l}`),
      confirm: async (x) => {
        log.push(`ask:${x.item.key}`);
        return true;
      },
    });
    const printed = log.findIndex((l) => l.startsWith("print:") && l.includes("DETAIL"));
    expect(printed).toBeGreaterThanOrEqual(0);
    expect(printed).toBeLessThan(log.findIndex((l) => l.startsWith("ask:")));
  });

  it("yes never approves red or changed; each is asked separately", async () => {
    const confirm = vi.fn(async () => true);
    const d = await decide([p("red"), p("yellow", "changed"), p("yellow")], { name: "s", origin: "remote", yes: true, interactive: true, confirm, print: () => {} });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(d.map((x) => x.via)).toEqual(["prompt", "prompt", "yes"]);
    expect(d.map((x) => x.approved)).toEqual([true, true, true]);
  });

  it("yes without a TTY: red refused, yellow approved", async () => {
    const d = await decide([p("red"), p("yellow")], { name: "s", origin: "remote", yes: true, interactive: false, print: () => {} });
    expect(d.map((x) => x.via)).toEqual(["refused-noninteractive", "yes"]);
    expect(d.map((x) => x.approved)).toEqual([false, true]);
  });

  it("a local suit approves new and changed files without a TTY; an MCP server is refused", async () => {
    const d = await decide([p("yellow"), p("yellow", "changed"), p("orange")], { name: "s", origin: "local", interactive: false, print: () => {} });
    expect(d.map((x) => x.via)).toEqual(["local-origin", "local-origin", "refused-noninteractive"]);
    expect(d.map((x) => x.approved)).toEqual([true, true, false]);
  });

  it("removing a restriction needs a prompt", async () => {
    const d = await decide([p("red", "removed", true)], { name: "s", origin: "local", interactive: false, print: () => {} });
    expect(d[0].approved).toBe(false);
    expect(d[0].via).toBe("refused-noninteractive");
  });

  it("a removed item without restriction is approved automatically, even red, and printed", async () => {
    const log: string[] = [];
    const confirm = vi.fn(async () => false);
    const d = await decide([p("red", "removed"), p("orange", "removed")], { name: "s", origin: "remote", interactive: true, confirm, print: (l) => log.push(l) });
    expect(confirm).not.toHaveBeenCalled();
    expect(d.map((x) => [x.approved, x.via, x.state])).toEqual([
      [true, "yes", "removed"],
      [true, "yes", "removed"],
    ]);
    expect(log.join("\n")).toContain("will be removed");
    expect(log.join("\n")).toContain(d[0].item.key);
  });

  it("unknown origin is treated like remote", async () => {
    const d = await decide([p("yellow")], { name: "s", origin: "unknown", interactive: false, print: () => {} });
    expect(d[0]).toMatchObject({ approved: false, via: "refused-noninteractive" });
  });

  it("a prompt answered no is an explicit refusal", async () => {
    const d = await decide([p("orange")], { name: "s", origin: "remote", interactive: true, confirm: async () => false, print: () => {} });
    expect(d[0]).toMatchObject({ approved: false, via: "refused", state: "new" });
  });

  it("isContent: what a local suit approves on its own; for a remote suit only an optional removal", () => {
    const file: Pending = { item: { ...item("yellow"), type: "file" }, state: "changed" };
    const server: Pending = { item: { ...item("orange"), type: "mcp" }, state: "new" };
    const gone: Pending = { item: { ...item("orange"), type: "mcp" }, state: "removed" };
    const goneRestriction: Pending = { item: { ...item("red"), type: "hook", restriction: true }, state: "removed" };
    expect([file, server, gone, goneRestriction].map((x) => isContent(x, "local"))).toEqual([true, false, true, false]);
    expect([file, server, gone, goneRestriction].map((x) => isContent(x, "remote"))).toEqual([false, false, true, false]);
    expect([file, server, gone, goneRestriction].map((x) => isContent(x, "unknown"))).toEqual([false, false, true, false]);
  });

  it("a changed item is shown as a line diff before the question", async () => {
    const log: string[] = [];
    const pend: Pending = { item: item("yellow"), state: "changed", previousDetail: "DETAIL yellow\nold line" };
    await decide([pend], {
      name: "s",
      origin: "remote",
      interactive: true,
      print: (l) => log.push(l),
      confirm: async () => {
        log.push("ASK");
        return true;
      },
    });
    const out = log.join("\n");
    expect(out).toContain("    - old line");
    expect(out).toContain("    + line two");
    expect(out).toContain("      DETAIL yellow");
    expect(out.indexOf("+ line two")).toBeLessThan(out.indexOf("ASK"));
  });

  it("without a TTY it never throws and says why, with the key escaped", async () => {
    const log: string[] = [];
    const evil: Pending = { item: item("red", true, "hook:\u001b[2Jx‮"), state: "new" };
    const d = await decide([evil], { name: "s", origin: "remote", interactive: false, print: (l) => log.push(l) });
    expect(d[0]).toMatchObject({ approved: false, via: "refused-noninteractive" });
    const out = log.join("\n");
    expect(out).toMatch(/interactive terminal/);
    expect(out).not.toContain("\u001b[2J");
    expect(out).not.toContain("‮");
    expect(out).toContain("\\x1b[2Jx\\u202e");
  });

  it("local origin wins over yes for a new yellow item", async () => {
    const d = await decide([p("yellow")], { name: "s", origin: "local", yes: true, interactive: false, print: () => {} });
    expect(d[0]).toMatchObject({ approved: true, via: "local-origin" });
  });

  it("a changed item without a previous detail says so instead of diffing against nothing", async () => {
    const log: string[] = [];
    const pend: Pending = { item: item("yellow"), state: "changed" };
    const d = await decide([pend], { name: "s", origin: "remote", interactive: false, print: (l) => log.push(l) });
    const out = log.join("\n");
    expect(out).toContain("(previous detail unknown)");
    expect(out).toContain("    DETAIL yellow");
    expect(out).not.toMatch(/^    - $/m);
    expect(out).not.toContain("+ DETAIL");
    expect(d[0]).toMatchObject({ approved: false, via: "refused-noninteractive" });
  });

  it("a huge changed item is still printed and refused without a TTY, quickly", async () => {
    const before = Array.from({ length: 50000 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 50000 }, (_, i) => `new ${i}`).join("\n");
    const it0: ReviewItemV2 = { ...item("yellow"), detail: after, hash: sha256Hex(after) };
    const log: string[] = [];
    const t = Date.now();
    const d = await decide([{ item: it0, state: "changed", previousDetail: before }], { name: "s", origin: "remote", yes: true, interactive: false, print: (l) => log.push(l) });
    expect(Date.now() - t).toBeLessThan(3000);
    expect(d[0]).toMatchObject({ approved: false, via: "refused-noninteractive" });
    const out = log.join("\n");
    expect(out).toContain("    - old 49999");
    expect(out).toContain("    + new 0");
  }, 10000);

  it("returns one decision per pending item, in order, and nothing for an empty list", async () => {
    expect(await decide([], { name: "s", origin: "remote", interactive: false, print: () => {} })).toEqual([]);
    const items = [p("yellow"), p("orange"), p("yellow", "removed")];
    const d = await decide(items, { name: "s", origin: "local", interactive: false, print: () => {} });
    expect(d.map((x) => x.item)).toEqual(items.map((x) => x.item));
    expect(d.map((x) => x.state)).toEqual(["new", "new", "removed"]);
  });
});

/**
 * A pending item of `type`. A `permissions` item's detail is `next` as
 * indented JSON (as the plan writes it), and it carries `prev` as the
 * previous snapshot's permissions.
 */
function pend(key: string, type: ItemType, risk: RiskClass, state: ItemState, next?: Permissions, prev: Permissions = {}): Pending {
  const detail = next !== undefined ? JSON.stringify(next, null, 2) : `DETAIL ${key}`;
  const restriction = type === "permissions" || type === "hook" || type === "settings" || type === "x" || type === "xhook";
  const out: Pending = { item: { key, type, risk, reason: "test item", detail, hash: sha256Hex(detail), restriction }, state };
  if (state === "changed") out.previousDetail = type === "permissions" ? JSON.stringify(prev, null, 2) : "old";
  if (type === "permissions") out.previousPermissions = prev;
  return out;
}

describe("decide: local suits (D6)", () => {
  it("a local suit: content auto, narrowing permissions auto, processes in one batch", async () => {
    const confirm = vi.fn();
    const confirmBatch = vi.fn(async () => true);
    const d = await decide(
      [
        pend("skills:a", "file", "orange", "new"),
        pend("permissions", "permissions", "red", "new", { shell: "deny" }),
        pend("mcp:fs", "mcp", "orange", "new"),
        pend("hook:s.0", "hook", "red", "new"),
      ],
      { name: "s", origin: "local", interactive: true, confirm, confirmBatch, print: () => {} },
    );
    expect(d.map((x) => x.via)).toEqual(["local-origin", "restrict-only", "local-batch", "local-batch"]);
    expect(d.map((x) => x.approved)).toEqual([true, true, true, true]);
    expect(confirm).not.toHaveBeenCalled();
    expect(confirmBatch).toHaveBeenCalledTimes(1);
    expect((confirmBatch.mock.calls[0] as unknown as [Pending[]])[0].map((p) => p.item.key)).toEqual(["mcp:fs", "hook:s.0"]);
  });

  it.each<[Permissions, Permissions]>([
    [{ shell: "deny" }, { shell: "prompt" }],
    [{ tool_deny: ["A", "B"] }, { tool_deny: ["A"] }],
    [{ network: "deny" }, {}],
    [{}, { shell: "allow" }],
    [{}, { filesystem: "full" }],
    [{}, { network: "allow", tool_deny: ["A"] }],
  ])("%j → %j is a widening: one batch", async (prev, next) => {
    const confirmBatch = vi.fn(async () => true);
    const d = await decide([pend("permissions", "permissions", "red", "changed", next, prev)], {
      name: "s",
      origin: "local",
      interactive: true,
      confirmBatch,
      print: () => {},
    });
    expect(confirmBatch).toHaveBeenCalledTimes(1);
    expect(d[0]).toMatchObject({ approved: true, via: "local-batch" });
  });

  it.each<[Permissions, Permissions]>([
    [{ shell: "prompt" }, { shell: "deny" }],
    [{ tool_deny: ["A"] }, { tool_deny: ["A", "B"] }],
    [{ shell: "deny" }, { shell: "deny" }],
    [{ shell: "allow" }, { shell: "allow", tool_deny: ["A"] }],
    [{ shell: "allow" }, { shell: "prompt" }],
  ])("%j → %j narrows: no prompt", async (prev, next) => {
    const confirmBatch = vi.fn(async () => true);
    const d = await decide([pend("permissions", "permissions", "red", "changed", next, prev)], {
      name: "s",
      origin: "local",
      interactive: false,
      confirmBatch,
      print: () => {},
    });
    expect(confirmBatch).not.toHaveBeenCalled();
    expect(d[0]).toMatchObject({ approved: true, via: "restrict-only" });
  });

  it("a removed permissions item is a widening, and so is one without a known previous value", async () => {
    const removed = pend("permissions", "permissions", "red", "removed", { shell: "deny" });
    const unknown: Pending = { ...pend("permissions", "permissions", "red", "new", { shell: "deny" }) };
    delete unknown.previousPermissions;
    for (const p0 of [removed, unknown]) {
      const confirmBatch = vi.fn(async () => true);
      const d = await decide([p0], { name: "s", origin: "local", interactive: true, confirmBatch, print: () => {} });
      expect(confirmBatch).toHaveBeenCalledTimes(1);
      expect(d[0].via).toBe("local-batch");
    }
  });

  it("a changed MCP item in a local suit goes into the batch", async () => {
    const confirmBatch = vi.fn(async () => true);
    const d = await decide([pend("skills:a", "file", "orange", "changed"), pend("mcp:fs", "mcp", "orange", "changed")], {
      name: "s",
      origin: "local",
      interactive: true,
      confirmBatch,
      print: () => {},
    });
    expect(d.map((x) => x.via)).toEqual(["local-origin", "local-batch"]);
    expect(confirmBatch).toHaveBeenCalledTimes(1);
  });

  it("--yes doesn't approve a new local MCP-only batch", async () => {
    const confirmBatch = vi.fn(async () => true);
    const log: string[] = [];
    const d = await decide([pend("mcp:fs", "mcp", "orange", "new"), pend("mcp:git", "mcp", "orange", "new")], {
      name: "s",
      origin: "local",
      yes: true,
      interactive: false,
      confirmBatch,
      print: (l) => log.push(l),
    });
    expect(confirmBatch).not.toHaveBeenCalled();
    expect(d.map((x) => [x.approved, x.via])).toEqual([
      [false, "refused-noninteractive"],
      [false, "refused-noninteractive"],
    ]);
    expect(log.join("\n")).toMatch(/interactive terminal/);
    expect(log.join("\n")).toContain("Refused 2 changes to suit 's'");
    const one: string[] = [];
    await decide([pend("mcp:fs", "mcp", "orange", "new")], { name: "s", origin: "local", interactive: false, print: (l) => one.push(l) });
    expect(one.join("\n")).toContain("Refused 1 change to suit 's'");
  });

  it("the batch answered no refuses every item in it; content stays approved", async () => {
    const d = await decide([pend("skills:a", "file", "yellow", "new"), pend("mcp:fs", "mcp", "orange", "new"), pend("hook:h", "hook", "red", "new")], {
      name: "s",
      origin: "local",
      interactive: true,
      confirmBatch: async () => false,
      print: () => {},
    });
    expect(d.map((x) => [x.approved, x.via])).toEqual([
      [true, "local-origin"],
      [false, "refused"],
      [false, "refused"],
    ]);
  });

  it("prints content as one line each, then every batch item in full, then the heading, then asks once", async () => {
    const log: string[] = [];
    await decide(
      [pend("skills:alpha", "file", "yellow", "changed"), pend("skills:beta", "file", "orange", "new"), pend("mcp:fs", "mcp", "orange", "new"), pend("hook:h", "hook", "red", "new")],
      {
        name: "my\u001bsuit",
        origin: "local",
        interactive: true,
        confirmBatch: async () => {
          log.push("ASK");
          return true;
        },
        print: (l) => log.push(l),
      },
    );
    const out = log.join("\n");
    expect(log).toContain("updated skills:alpha");
    expect(log).toContain("added skills:beta");
    expect(out).not.toContain("DETAIL skills:");
    const heading = "Approve these 2 changes to suit 'my\\x1bsuit'? They start processes or widen permissions.";
    expect(out).toContain(heading);
    expect(out).not.toContain("\u001b");
    expect(out.indexOf("DETAIL mcp:fs")).toBeLessThan(out.indexOf("DETAIL hook:h"));
    expect(out.indexOf("DETAIL hook:h")).toBeLessThan(out.indexOf(heading));
    expect(out.indexOf(heading)).toBeLessThan(out.indexOf("ASK"));
  });

  it("a removed optional item is still approved automatically; a removed restriction goes into the batch", async () => {
    const confirmBatch = vi.fn(async () => true);
    const d = await decide([pend("mcp:old", "mcp", "orange", "removed"), pend("hook:h", "hook", "red", "removed")], {
      name: "s",
      origin: "local",
      interactive: true,
      confirmBatch,
      print: () => {},
    });
    expect(d.map((x) => [x.approved, x.via])).toEqual([
      [true, "yes"],
      [true, "local-batch"],
    ]);
    expect((confirmBatch.mock.calls[0] as unknown as [Pending[]])[0].map((p) => p.item.key)).toEqual(["hook:h"]);
  });

  it("Ctrl-C in the batch prompt rejects", async () => {
    await expect(
      decide([pend("mcp:fs", "mcp", "orange", "new")], {
        name: "s",
        origin: "local",
        interactive: true,
        confirmBatch: async () => {
          throw new Error("interrupted");
        },
        print: () => {},
      }),
    ).rejects.toThrow("interrupted");
  });

  it("a remote suit keeps one prompt per item", async () => {
    const confirm = vi.fn(async () => true);
    const confirmBatch = vi.fn(async () => true);
    const d = await decide([pend("mcp:fs", "mcp", "orange", "new"), pend("hook:h", "hook", "red", "new")], {
      name: "s",
      origin: "remote",
      interactive: true,
      confirm,
      confirmBatch,
      print: () => {},
    });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirmBatch).not.toHaveBeenCalled();
    expect(d.map((x) => x.via)).toEqual(["prompt", "prompt"]);
  });
});

describe("lineDiff", () => {
  it("lineDiff keeps order and duplicates", () => expect(lineDiff("a\nb\nb", "b\na\nb")).toBe("- a\n  b\n+ a\n  b"));

  it("marks pure additions, removals and unchanged text", () => {
    expect(lineDiff("x", "x")).toBe("  x");
    expect(lineDiff("x", "x\ny")).toBe("  x\n+ y");
    expect(lineDiff("x\ny", "y")).toBe("- x\n  y");
    expect(lineDiff("a\nb", "c")).toBe("- a\n- b\n+ c");
  });

  it("trims common lines, so a small change in a large text diffs exactly", () => {
    const base = Array.from({ length: 20000 }, (_, i) => `l${i}`);
    const changed = [...base];
    changed[10000] = "CHANGED";
    const t = Date.now();
    const out = lineDiff(base.join("\n"), changed.join("\n")).split("\n");
    expect(Date.now() - t).toBeLessThan(2000);
    expect(out).toHaveLength(20001);
    expect(out[9999]).toBe("  l9999");
    expect(out[10000]).toBe("- l10000");
    expect(out[10001]).toBe("+ CHANGED");
    expect(out[20000]).toBe("  l19999");
  });

  it("above the cell cap, prints every remaining line as removed then added", () => {
    const a = Array.from({ length: 20000 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 20000 }, (_, i) => `b${i}`);
    const t = Date.now();
    const out = lineDiff(["same", ...a, "end"].join("\n"), ["same", ...b, "end"].join("\n"));
    expect(Date.now() - t).toBeLessThan(2000);
    expect(out).toBe(["  same", ...a.map((x) => `- ${x}`), ...b.map((x) => `+ ${x}`), "  end"].join("\n"));
  });
});
