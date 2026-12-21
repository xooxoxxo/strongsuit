// Shared client wiring for the animated figures: stage controller, pause rules (hover, focus,
// off-screen, hidden tab), Motion loaded on the client only, and cancel-on-seek.
// The component keeps its own declarative state; this only decides WHEN to apply it and play.
import { nextTick, onBeforeUnmount, onMounted, ref, type Ref } from "vue";
import { createStageController, shouldAnimate, type PauseReason, type StageController, type StageSpec } from "./timeline";

type Controls = { stop(): void };
export interface PlayCtx {
  root: HTMLElement;
  motion: typeof import("motion");
  track(c: Controls): void;
  later(fn: () => void, ms: number): void;
}

export function useFigure(
  root: Ref<HTMLElement | null>,
  stages: StageSpec[],
  /** set the declarative end state of stage `i` (runs on every stage change, before play) */
  applyState: (i: number) => void,
  /** animate INTO that state; skipped if another stage started meanwhile */
  play: (i: number, ctx: PlayCtx) => void,
) {
  const animated = ref(false);
  let controller: StageController | null = null;
  let motion: typeof import("motion") | null = null;
  let token = 0;
  const running: Controls[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const cleanups: (() => void)[] = [];

  function cancelAll() {
    running.splice(0).forEach((a) => a.stop());
    timers.splice(0).forEach(clearTimeout);
    // Motion commits its last frame inline; the declarative state is the source of truth.
    root.value?.querySelectorAll("[data-anim]").forEach((el) => el.removeAttribute("style"));
  }

  async function applyStage(i: number) {
    const mine = ++token;
    cancelAll();
    applyState(i);
    await nextTick();
    if (mine !== token || !motion || !root.value) return;
    play(i, {
      root: root.value,
      motion,
      track: (c) => running.push(c),
      later: (fn, ms) => timers.push(setTimeout(fn, ms)),
    });
  }

  const seek = (i: number) => controller?.seek(i);

  onMounted(async () => {
    if (!shouldAnimate(window) || !root.value) return;
    const m = await import("motion");
    if (!root.value) return; // unmounted while loading
    motion = m;
    animated.value = true;
    const el = root.value;
    const ctrl = (controller = createStageController(stages));
    ctrl.onStage((i) => void applyStage(i));

    const on = <T extends EventTarget>(t: T, ev: string, fn: EventListener) => {
      t.addEventListener(ev, fn);
      cleanups.push(() => t.removeEventListener(ev, fn));
    };
    const pair = (r: PauseReason, start: string, end: string) => {
      on(el, start, () => ctrl.pause(r));
      on(el, end, () => ctrl.resume(r));
    };
    pair("hover", "mouseenter", "mouseleave");
    pair("focus", "focusin", "focusout");
    on(document, "visibilitychange", () => (document.hidden ? ctrl.pause("hidden") : ctrl.resume("hidden")));
    if (document.hidden) ctrl.pause("hidden");

    ctrl.pause("offscreen"); // until the observer says it is on screen
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1];
        if (e.isIntersecting) ctrl.resume("offscreen");
        else ctrl.pause("offscreen");
      },
      { threshold: 0.2 },
    );
    io.observe(el);
    cleanups.push(() => io.disconnect());
    ctrl.start();
  });

  onBeforeUnmount(() => {
    token++;
    controller?.dispose();
    controller = null;
    cleanups.splice(0).forEach((f) => f());
    running.splice(0).forEach((a) => a.stop());
    timers.splice(0).forEach(clearTimeout);
  });

  return { animated, seek };
}
