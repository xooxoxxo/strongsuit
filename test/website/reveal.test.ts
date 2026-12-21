import { describe, test, expect } from "vitest";
import { revealPlan } from "../../website/.vitepress/theme/landing/reveal";

describe("revealPlan", () => {
  test("in view at load shows", () => expect(revealPlan(100, 800, false)).toBe("show"));
  test("below the fold animates", () => expect(revealPlan(1200, 800, false)).toBe("animate"));
  test("reduced motion always shows", () => expect(revealPlan(1200, 800, true)).toBe("show"));
});
