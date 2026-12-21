import { nextTick } from "vue";
import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import "./tokens.css";
import "./custom.css";

const theme: Theme = {
  extends: DefaultTheme,
  enhanceApp({ router }) {
    if (typeof document === "undefined" || !("startViewTransition" in document)) return;
    // VitePress route hooks cannot wait for the DOM update, so wrap router.go
    // and resolve the transition once the new page has rendered.
    const go = router.go.bind(router);
    router.go = async (to) => {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return go(to);
      const transition = document.startViewTransition(async () => {
        await go(to);
        await nextTick();
      });
      await transition.updateCallbackDone.catch(() => {});
    };
  },
};

export default theme;
