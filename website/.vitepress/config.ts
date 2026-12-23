import { defineConfig } from "vitepress";
import { SUPPORT_URL } from "./site-constants";

const SITE = "https://xooxoxxo.github.io/strongsuit/";

export default defineConfig({
  lang: "en",
  title: "strongsuit",
  description:
    "Agentic suits for Claude Code and Codex — skills, MCP servers, plugins, and hooks as named, atomically-switchable bundles with a review pipeline for remote installs.",
  base: "/strongsuit/",
  sitemap: { hostname: SITE },
  transformPageData(pageData) {
    const path = pageData.relativePath.replace(/index\.md$/, "").replace(/\.md$/, ".html");
    pageData.frontmatter.head ??= [];
    pageData.frontmatter.head.push(["link", { rel: "canonical", href: SITE + path }]);
  },
  head: [
    ["link", { rel: "icon", href: "/strongsuit/favicon.ico", sizes: "48x48" }],
    ["link", { rel: "icon", type: "image/svg+xml", href: "/strongsuit/favicon.svg" }],
    ["link", { rel: "apple-touch-icon", href: "/strongsuit/apple-touch-icon.png" }],
    ["meta", { name: "theme-color", content: "#0d0c0a" }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "strongsuit" }],
    ["meta", { property: "og:url", content: SITE }],
    ["meta", { property: "og:image", content: SITE + "og.png" }],
    ["meta", { property: "og:image:width", content: "1200" }],
    ["meta", { property: "og:image:height", content: "630" }],
    ["meta", { property: "og:image:alt", content: "strongsuit — dress your agent for the occasion" }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ["meta", { name: "twitter:title", content: "strongsuit — dress your agent for the occasion" }],
    [
      "meta",
      {
        name: "twitter:description",
        content: "Named, atomically-switchable bundles of Claude Code and Codex customization, with a review pipeline for anything remote.",
      },
    ],
    ["meta", { name: "twitter:image", content: SITE + "og.png" }],
    ["link", { rel: "preconnect", href: "https://fonts.googleapis.com" }],
    ["link", { rel: "preconnect", href: "https://fonts.gstatic.com", crossorigin: "" }],
    [
      "link",
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=Ubuntu+Sans:wght@400;500&family=Space+Mono:wght@400;700&display=swap",
      },
    ],
    ["meta", { property: "og:title", content: "strongsuit — dress your agent for the occasion" }],
    [
      "meta",
      {
        property: "og:description",
        content:
          "Named, atomically-switchable bundles of Claude Code and Codex customization, with a review pipeline for anything remote.",
      },
    ],
  ],
  appearance: "force-dark",
  themeConfig: {
    logo: { src: "/logo.png", width: 36, height: 24 },
    nav: [
      { text: "Guide", link: "/guide/getting-started" },
      { text: "Reference", link: "/reference/commands" },
      { text: "GitHub", link: "https://github.com/xooxoxxo/strongsuit" },
    ],
    sidebar: [
      {
        text: "Guide",
        items: [
          { text: "Getting started", link: "/guide/getting-started" },
          { text: "Suits", link: "/guide/suits" },
          { text: "Installing remote suits", link: "/guide/review" },
          { text: "Per-session suits", link: "/guide/sessions" },
          { text: "Suits on Codex", link: "/guide/codex" },
          { text: "Safety model", link: "/guide/safety" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Commands", link: "/reference/commands" },
          { text: "Suit manifest", link: "/reference/manifest" },
        ],
      },
    ],
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: "https://github.com/xooxoxxo/strongsuit" }],
    footer: {
      message:
        "MIT licensed. Token figures are estimates, not measurements." +
        (SUPPORT_URL ? ` · <a href="${SUPPORT_URL}" rel="noopener">Support the maintainer</a>` : ""),
      copyright: "© 2026 xooxoxxo",
    },
  },
});
