import { describe, test, expect } from "vitest";
import { revealPlan, revealFallback } from "../../website/.vitepress/theme/landing/reveal";

describe("revealPlan", () => {
  test("in view at load shows", () => expect(revealPlan(100, 800, false)).toBe("show"));
  test("below the fold animates", () => expect(revealPlan(1200, 800, false)).toBe("animate"));
  test("reduced motion always shows", () => expect(revealPlan(1200, 800, true)).toBe("show"));
});

describe("revealFallback", () => {
  test("clears hidden inline styles on the element and its children", () => {
    const mk = () => ({ style: { opacity: "0", transform: "translateY(16px)" } }) as unknown as HTMLElement;
    const el = mk();
    const child = mk();
    revealFallback(el, [child]);
    expect(el.style.opacity).toBe("");
    expect(el.style.transform).toBe("");
    expect(child.style.opacity).toBe("");
  });
});
