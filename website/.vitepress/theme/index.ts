import { nextTick } from "vue";
import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import "./tokens.css";
import "./custom.css";
import FigFlow from "./figure/FigFlow.vue";
import FigDrift from "./figure/FigDrift.vue";
import Landing from "./landing/Landing.vue";
import { vReveal } from "./landing/reveal";

const FALLBACK_MS = 3000;

const theme: Theme = {
  extends: DefaultTheme,
  enhanceApp({ app, router }) {
    app.component("FigFlow", FigFlow);
    app.component("FigDrift", FigDrift);
    app.component("Landing", Landing);
    app.directive("reveal", vReveal);
    if (typeof document === "undefined" || !("startViewTransition" in document)) return;
    // Every link click goes through VitePress's internal go(), which awaits
    // onBeforeRouteChange before loading and onAfterRouteChange after. Start the
    // view transition in the first and finish it in the second.
    let finish: (() => void) | null = null;
    const prevBefore = router.onBeforeRouteChange;
    const prevAfter = router.onAfterRouteChange;

    router.onBeforeRouteChange = async (to) => {
      if ((await prevBefore?.(to)) === false) return false;
      finish?.(); // never leave an earlier transition hanging
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      // Resolves once the browser has captured the old page (that is when the update callback
      // runs). go() must not swap content before then, or a prefetched route (which loads in
      // microtasks) would be captured already swapped and the cross-fade would no-op.
      let captured!: () => void;
      const oldCaptured = new Promise<void>((r) => (captured = r));
      const transition = document.startViewTransition(
        () =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, FALLBACK_MS); // go() threw: unfreeze
            finish = () => {
              clearTimeout(timer);
              finish = null;
              resolve();
            };
            captured();
          }),
      );
      transition.ready.catch(() => {});
      transition.finished.catch(() => {});
      await Promise.race([oldCaptured, new Promise<void>((r) => setTimeout(r, 1000))]);
    };

    router.onAfterRouteChange = async (to) => {
      await prevAfter?.(to);
      await nextTick();
      finish?.();
    };
  },
};

export default theme;
