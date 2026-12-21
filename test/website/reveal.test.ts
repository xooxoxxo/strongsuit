import { describe, test, expect, vi } from "vitest";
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

describe("vReveal failure path", () => {
  test("motion arriving after the safety timeout does not run enter() or fire onEnter twice", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const animate = vi.fn(() => ({ finished: Promise.resolve() }));
    const inView = vi.fn(() => () => {});
    vi.doMock("motion", async () => {
      await gate;
      return { animate, inView };
    });
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }), innerHeight: 800 });
    const el = {
      style: { opacity: "", transform: "" },
      getBoundingClientRect: () => ({ top: 5000, bottom: 5100 }),
      querySelectorAll: () => [],
    } as unknown as HTMLElement;
    const onEnter = vi.fn();
    const { vReveal } = await import("../../website/.vitepress/theme/landing/reveal");
    (vReveal.mounted as (el: HTMLElement, b: { value: { onEnter: () => void } }) => void)(el, { value: { onEnter } });
    expect(el.style.opacity).toBe("0");
    vi.advanceTimersByTime(3000); // safety timer: show as rendered
    expect(onEnter).toHaveBeenCalledTimes(1);
    expect(el.style.opacity).toBe("");
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(inView).not.toHaveBeenCalled();
    expect(animate).not.toHaveBeenCalled();
    expect(onEnter).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.doUnmock("motion");
  });
});
