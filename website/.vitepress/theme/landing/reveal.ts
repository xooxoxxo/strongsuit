import type { Directive } from "vue";

export interface RevealOptions {
  onEnter?: () => void;
}

/** Already on screen at load, or reduced motion: show as rendered. Otherwise animate in. */
export function revealPlan(rectTop: number, viewportH: number, reduced: boolean): "show" | "animate" {
  if (reduced) return "show";
  return rectTop < viewportH ? "show" : "animate";
}

/** Clear the JS-applied hidden state so the element shows as server-rendered. */
export function revealFallback(el: HTMLElement, children: HTMLElement[] = []): void {
  el.style.opacity = "";
  el.style.transform = "";
  children.forEach((c) => (c.style.opacity = ""));
}

type Stop = () => void;
const stops = new WeakMap<HTMLElement, Stop>();

export const vReveal: Directive<HTMLElement, RevealOptions | undefined> = {
  mounted(el, binding) {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const onEnter = binding.value?.onEnter;
    if (revealPlan(el.getBoundingClientRect().top, window.innerHeight, reduced) === "show") {
      if (!reduced) onEnter?.();
      return;
    }
    // Hidden from JS only, never from SSR CSS: without JS the page stays fully visible.
    el.style.opacity = "0";
    el.style.transform = "translateY(16px)";
    const children = Array.from(el.querySelectorAll<HTMLElement>("[data-reveal-child]"));
    let cancelled = false;
    let failed = false;
    let stopObserving: Stop = () => {};
    let safety: ReturnType<typeof setTimeout> | undefined;
    stops.set(el, () => {
      cancelled = true;
      clearTimeout(safety);
      stopObserving();
    });
    const fail = () => {
      if (cancelled || failed) return;
      failed = true;
      revealFallback(el, children);
      onEnter?.();
    };
    // Motion never arriving (offline, blocked chunk) must not leave the page hidden.
    safety = setTimeout(fail, 3000);
    void import("motion").then(({ animate, inView }) => {
      clearTimeout(safety);
      if (cancelled || failed) return; // the safety timer already showed it and fired onEnter
      let entered = false;
      const enter = () => {
        if (entered) return;
        entered = true;
        animate(el, { opacity: 1, transform: "translateY(0px)" }, { type: "spring", bounce: 0, duration: 0.7 }).finished.then(
          () => {
            el.style.opacity = "";
            el.style.transform = "";
          },
        );
        children.forEach((c, i) => {
          c.style.opacity = "0";
          animate(c, { opacity: 1 }, { duration: 0.5, delay: 0.1 + i * 0.06 }).finished.then(() => (c.style.opacity = ""));
        });
        onEnter?.();
      };
      // Scrolled past before motion finished loading: reveal now rather than never.
      if (el.getBoundingClientRect().bottom < 0) return enter();
      stopObserving = inView(el, () => enter(), { amount: 0.15 });
    }, () => {
      clearTimeout(safety);
      fail();
    });
  },
  unmounted(el) {
    stops.get(el)?.();
    stops.delete(el);
  },
};
