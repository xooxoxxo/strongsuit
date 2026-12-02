import { describe, it, expect } from "vitest";
import { tokenize, scoreSuit, autoSelectSuit } from "../src/auto-select.js";
import type { SuitManifest } from "../src/suits.js";

const suit = (name: string, extra: Partial<SuitManifest> = {}): SuitManifest => ({
  name,
  ...extra,
});

describe("tokenize", () => {
  it("lowercases, drops stop words, and splits hyphenated tokens both ways", () => {
    const tokens = tokenize("Fix the Auto-Select for THIS task");
    expect(tokens).toContain("fix");
    expect(tokens).toContain("auto-select");
    expect(tokens).toContain("auto");
    expect(tokens).toContain("select");
    expect(tokens).not.toContain("the");
    expect(tokens).not.toContain("this");
    expect(tokens).not.toContain("task");
  });
});

describe("scoreSuit weights", () => {
  it("name ×3 outweighs tag ×2 outweighs description ×1", () => {
    const task = new Set(tokenize("debugging session"));
    const byName = scoreSuit(task, suit("debugging"));
    const byTag = scoreSuit(task, suit("a", { tags: ["debugging"] }));
    const byDescription = scoreSuit(task, suit("b", { description: "for debugging things" }));

    expect(byName.score).toBe(3);
    expect(byTag.score).toBe(2);
    expect(byDescription.score).toBe(1);
  });

  it("a multi-word tag only counts when every token appears in the task", () => {
    const task = new Set(tokenize("touch the socotra config"));
    expect(scoreSuit(task, suit("s", { tags: ["socotra config"] })).score).toBe(2);
    expect(scoreSuit(task, suit("s", { tags: ["socotra mart"] })).score).toBe(0);
  });

  it("records what matched, for the inspectable decision line", () => {
    const task = new Set(tokenize("fix typescript build"));
    const scored = scoreSuit(task, suit("coding", { tags: ["typescript"] }));
    expect(scored.matched).toContain("typescript");
  });
});

describe("autoSelectSuit refusals", () => {
  it("picks the single best-scoring suit", () => {
    const { chosen } = autoSelectSuit("fix the typescript bug", [
      suit("coding", { tags: ["typescript"] }),
      suit("writing", { tags: ["prose"] }),
    ]);
    expect(chosen.name).toBe("coding");
  });

  it("throws when no suits exist", () => {
    expect(() => autoSelectSuit("anything", [])).toThrow(/No suits defined/);
  });

  it("throws on zero signal, listing every score", () => {
    expect(() =>
      autoSelectSuit("completely unrelated request", [suit("coding"), suit("writing")])
    ).toThrow(/no signal .*coding=0.*writing=0/);
  });

  it("throws on a tie at the top instead of guessing", () => {
    expect(() =>
      autoSelectSuit("review", [
        suit("coding", { tags: ["review"] }),
        suit("writing", { tags: ["review"] }),
      ])
    ).toThrow(/refuses to guess/);
  });
});
