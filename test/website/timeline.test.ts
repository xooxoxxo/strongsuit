import { describe, test, expect } from "vitest";
import { createStageController, shouldAnimate, type StageSpec } from "../../website/.vitepress/theme/figure/timeline";

const stages: StageSpec[] = [100, 200, 300, 400, 500].map((d, i) => ({ id: `s${i}`, label: `S${i}`, durationMs: d }));

function fakeClock() {
  let t = 0;
  let pending: { id: number; fn: () => void; at: number }[] = [];
  let next = 1;
  return {
    now: () => t,
    setTimeout(fn: () => void, ms: number) {
      const id = next++;
      pending.push({ id, fn, at: t + ms });
      return id;
    },
    clearTimeout(h: unknown) {
      pending = pending.filter((p) => p.id !== h);
    },
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const due = pending.filter((p) => p.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        pending = pending.filter((p) => p !== due);
        t = due.at;
        due.fn();
      }
      t = end;
    },
    count: () => pending.length,
  };
}

function setup(holdMs = 1500) {
  const clock = fakeClock();
  const ctl = createStageController(stages, { clock, holdMs });
  const seen: number[] = [];
  ctl.onStage((i) => seen.push(i));
  return { clock, ctl, seen };
}

describe("stage controller", () => {
  test("start emits 0, advances, loops after hold", () => {
    const { clock, ctl, seen } = setup();
    ctl.start();
    expect(seen).toEqual([0]);
    clock.advance(100);
    expect(seen).toEqual([0, 1]);
    clock.advance(200 + 300 + 400);
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    clock.advance(500 + 1499);
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    clock.advance(1);
    expect(seen).toEqual([0, 1, 2, 3, 4, 0]);
  });

  test("pause stops, resume continues with remaining time", () => {
    const { clock, ctl, seen } = setup();
    ctl.start();
    clock.advance(60);
    ctl.pause("offscreen");
    clock.advance(10000);
    expect(seen).toEqual([0]);
    expect(clock.count()).toBe(0);
    ctl.resume("offscreen");
    clock.advance(39);
    expect(seen).toEqual([0]);
    clock.advance(1);
    expect(seen).toEqual([0, 1]);
  });

  test("runs again only when no reason is left", () => {
    const { clock, ctl, seen } = setup();
    ctl.start();
    ctl.pause("hover");
    ctl.pause("offscreen");
    ctl.resume("hover");
    clock.advance(1000);
    expect(seen).toEqual([0]);
    ctl.resume("offscreen");
    clock.advance(100);
    expect(seen).toEqual([0, 1]);
  });

  test("seek keeps a single timer", () => {
    const { clock, ctl, seen } = setup();
    ctl.start();
    ctl.seek(3);
    expect(seen).toEqual([0, 3]);
    expect(clock.count()).toBe(1);
    for (let i = 0; i < 5; i++) ctl.seek(i);
    expect(clock.count()).toBe(1);
    expect(ctl.current()).toBe(4);
  });

  test("seek restarts the full duration of the target stage", () => {
    const { clock, ctl, seen } = setup();
    ctl.start();
    clock.advance(50);
    ctl.seek(1);
    clock.advance(199);
    expect(seen).toEqual([0, 1]);
    clock.advance(1);
    expect(seen).toEqual([0, 1, 2]);
  });

  test("seek while paused changes stage without a timer", () => {
    const { clock, ctl, seen } = setup();
    ctl.start();
    ctl.pause("hover");
    ctl.seek(2);
    expect(ctl.current()).toBe(2);
    expect(seen).toEqual([0, 2]);
    expect(clock.count()).toBe(0);
    ctl.resume("hover");
    clock.advance(300);
    expect(seen).toEqual([0, 2, 3]);
  });

  test("seek clamps", () => {
    const { ctl } = setup();
    ctl.start();
    ctl.seek(9);
    expect(ctl.current()).toBe(4);
    ctl.seek(-1);
    expect(ctl.current()).toBe(0);
  });

  test("dispose clears timers and stops emitting", () => {
    const { clock, ctl, seen } = setup();
    ctl.start();
    ctl.dispose();
    expect(clock.count()).toBe(0);
    clock.advance(100000);
    expect(seen).toEqual([0]);
  });

  test("onStage unsubscribe", () => {
    const { clock, ctl, seen } = setup();
    const extra: number[] = [];
    const off = ctl.onStage((i) => extra.push(i));
    ctl.start();
    off();
    clock.advance(100);
    expect(extra).toEqual([0]);
    expect(seen).toEqual([0, 1]);
  });
});

describe("shouldAnimate", () => {
  test("false on reduced motion", () => {
    expect(shouldAnimate({ matchMedia: (q) => ({ matches: q.includes("reduce") }) })).toBe(false);
  });
  test("true otherwise", () => {
    expect(shouldAnimate({ matchMedia: () => ({ matches: false }) })).toBe(true);
  });
  test("false without matchMedia", () => {
    expect(shouldAnimate({})).toBe(false);
  });
});
