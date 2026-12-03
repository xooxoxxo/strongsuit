import { describe, expect, it, vi } from "vitest";
import { decide, lineDiff, type ItemState, type Pending } from "../../src/core/review/decide.js";
import { sha256Hex } from "../../src/core/hash.js";
import type { ReviewItemV2, RiskClass } from "../../src/core/review/plan.js";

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
    const d = await decide([p("red"), p("yellow", "changed"), p("yellow")], { origin: "remote", yes: true, interactive: true, confirm, print: () => {} });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(d.map((x) => x.via)).toEqual(["prompt", "prompt", "yes"]);
    expect(d.map((x) => x.approved)).toEqual([true, true, true]);
  });

  it("yes without a TTY: red refused, yellow approved", async () => {
    const d = await decide([p("red"), p("yellow")], { origin: "remote", yes: true, interactive: false, print: () => {} });
    expect(d.map((x) => x.via)).toEqual(["refused-noninteractive", "yes"]);
    expect(d.map((x) => x.approved)).toEqual([false, true]);
  });

  it("local origin covers only new yellow items", async () => {
    const d = await decide([p("yellow"), p("yellow", "changed"), p("orange")], { origin: "local", interactive: false, print: () => {} });
    expect(d.map((x) => x.via)).toEqual(["local-origin", "refused-noninteractive", "refused-noninteractive"]);
    expect(d.map((x) => x.approved)).toEqual([true, false, false]);
  });

  it("removing a restriction needs a prompt", async () => {
    const d = await decide([p("red", "removed", true)], { origin: "local", interactive: false, print: () => {} });
    expect(d[0].approved).toBe(false);
    expect(d[0].via).toBe("refused-noninteractive");
  });

  it("a removed item without restriction is approved automatically, even red, and printed", async () => {
    const log: string[] = [];
    const confirm = vi.fn(async () => false);
    const d = await decide([p("red", "removed"), p("orange", "removed")], { origin: "remote", interactive: true, confirm, print: (l) => log.push(l) });
    expect(confirm).not.toHaveBeenCalled();
    expect(d.map((x) => [x.approved, x.via, x.state])).toEqual([
      [true, "yes", "removed"],
      [true, "yes", "removed"],
    ]);
    expect(log.join("\n")).toContain("will be removed");
    expect(log.join("\n")).toContain(d[0].item.key);
  });

  it("unknown origin is treated like remote", async () => {
    const d = await decide([p("yellow")], { origin: "unknown", interactive: false, print: () => {} });
    expect(d[0]).toMatchObject({ approved: false, via: "refused-noninteractive" });
  });

  it("a prompt answered no is a rejection via prompt", async () => {
    const d = await decide([p("orange")], { origin: "remote", interactive: true, confirm: async () => false, print: () => {} });
    expect(d[0]).toMatchObject({ approved: false, via: "prompt", state: "new" });
  });

  it("a changed item is shown as a line diff before the question", async () => {
    const log: string[] = [];
    const pend: Pending = { item: item("yellow"), state: "changed", previousDetail: "DETAIL yellow\nold line" };
    await decide([pend], {
      origin: "local",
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
    const d = await decide([evil], { origin: "remote", interactive: false, print: (l) => log.push(l) });
    expect(d[0]).toMatchObject({ approved: false, via: "refused-noninteractive" });
    const out = log.join("\n");
    expect(out).toMatch(/interactive terminal/);
    expect(out).not.toContain("\u001b[2J");
    expect(out).not.toContain("‮");
    expect(out).toContain("\\x1b[2Jx\\u202e");
  });

  it("local origin wins over yes for a new yellow item", async () => {
    const d = await decide([p("yellow")], { origin: "local", yes: true, interactive: false, print: () => {} });
    expect(d[0]).toMatchObject({ approved: true, via: "local-origin" });
  });

  it("a changed item without a previous detail says so instead of diffing against nothing", async () => {
    const log: string[] = [];
    const pend: Pending = { item: item("yellow"), state: "changed" };
    const d = await decide([pend], { origin: "remote", interactive: false, print: (l) => log.push(l) });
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
    const d = await decide([{ item: it0, state: "changed", previousDetail: before }], { origin: "local", yes: true, interactive: false, print: (l) => log.push(l) });
    expect(Date.now() - t).toBeLessThan(3000);
    expect(d[0]).toMatchObject({ approved: false, via: "refused-noninteractive" });
    const out = log.join("\n");
    expect(out).toContain("    - old 49999");
    expect(out).toContain("    + new 0");
  }, 10000);

  it("returns one decision per pending item, in order, and nothing for an empty list", async () => {
    expect(await decide([], { origin: "remote", interactive: false, print: () => {} })).toEqual([]);
    const items = [p("yellow"), p("orange"), p("yellow", "removed")];
    const d = await decide(items, { origin: "local", interactive: false, print: () => {} });
    expect(d.map((x) => x.item)).toEqual(items.map((x) => x.item));
    expect(d.map((x) => x.state)).toEqual(["new", "new", "removed"]);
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
