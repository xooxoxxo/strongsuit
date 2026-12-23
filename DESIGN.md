---
name: strongsuit
description: A CLI landing and docs site as a quiet technical console; brushed-chrome type and gold flow lines on near-black, with two animated figures that explain the product.
colors:
  surface: "#0d0c0a"
  panel: "#14120f"
  panel-high: "#1a1813"
  hair: "rgba(243, 236, 220, 0.16)"
  thread: "rgba(224, 168, 46, 0.28)"
  gold: "#e0a82e"
  gold-hover: "#f0bd4a"
  gold-deep: "#b28414"
  text: "#efe9db"
  text-body: "#b5b0a3"
  paper: "#f3ecdc"
  paper-ink: "#221d14"
  error: "#e07a7a"
  error-paper: "#9e2a2b"
typography:
  display:
    fontFamily: "Space Grotesk, system-ui, sans-serif"
    fontSize: "clamp(2.6rem, 7.4vw, 5.6rem)"
    fontWeight: 700
    lineHeight: 1.02
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Space Grotesk, system-ui, sans-serif"
    fontSize: "clamp(1.9rem, 4vw, 3rem)"
    fontWeight: 600
    lineHeight: 1.1
    letterSpacing: "-0.025em"
  body:
    fontFamily: "Ubuntu Sans, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "Space Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    letterSpacing: "0.14em"
    textTransform: uppercase
  mono:
    fontFamily: "Space Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.85rem"
    lineHeight: 1.55
spacing:
  section: "96px"
  edge: "clamp(20px, 5vw, 48px)"
  content-max: "1200px"
rounded:
  panel: "12px"
  control: "8px"
  chip: "4px"
components:
  button-primary:
    backgroundColor: "{colors.gold}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
  button-primary-hover:
    backgroundColor: "{colors.gold-hover}"
  command-field:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text}"
    typography: "{typography.mono}"
    borderWidth: "1px solid {colors.hair}"
    rounded: "{rounded.control}"
  panel:
    backgroundColor: "{colors.panel}"
    borderWidth: "1px solid {colors.hair}"
    rounded: "{rounded.panel}"
  chip:
    backgroundColor: "{colors.panel-high}"
    textColor: "{colors.text-body}"
    typography: "{typography.mono}"
    rounded: "{rounded.chip}"
  chip-approved:
    textColor: "{colors.gold}"
    borderWidth: "1px solid {colors.thread}"
  tag-card:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.paper-ink}"
    rounded: "{rounded.chip}"
---

# Design System: strongsuit

## Overview

A quiet technical console for a CLI. Near-black surfaces with a faint grid, brushed-chrome
display type, mono for everything a terminal would print, and one accent: gold. The site is
dark only (`appearance: "force-dark"`, no toggle). Two animated figures do the explaining;
the rest of the page stays still and readable.

Gold highlights the lapels and the last four letters of the name. In the interface, it marks
primary buttons, active or approved states and flow lines. Blue is confined to the collar gem.

## Colors

- **Surface** `#0d0c0a`, **panel** `#14120f`, **panel-high** `#1a1813`: three steps of near-black.
- **Hair** `rgba(243,236,220,0.16)`: every 1px border. **Thread** `rgba(224,168,46,0.28)`: a gold border at rest, for approved chips and flow lines.
- **Gold** `#e0a82e`, hover `#f0bd4a`, deep `#b28414`.
- **Text** `#efe9db` for headings and controls, **body** `#b5b0a3` for running text.
- **Paper** `#f3ecdc` with ink `#221d14`: the review tag card only. It is the one light object on the page, like a garment tag.
- **Error** `#e07a7a` on dark, `#9e2a2b` on paper.

Tokens live in `website/.vitepress/theme/tokens.css` as `--ss-*` custom properties. Components
read the variables; they never hard-code these hex values.

## Typography

- **Space Grotesk** (500/600/700): headings, wordmark, buttons. The hero headline carries a vertical brushed-chrome gradient, `#f6f3ea` to `#8a8478` (bright silver to warm grey), clipped to the text.
- **Ubuntu Sans** (400/500): body copy.
- **Space Mono** (400/700): commands, terminal text, and uppercase labels with `0.14em` tracking such as `01 // PROBLEM`.

One Google Fonts `<link>` with `display=swap`, set in `website/.vitepress/config.ts`.
Headlines run tight (`-0.025em` to `-0.035em`); labels run wide.

## Layout

One column, `1200px` max, side padding `clamp(20px, 5vw, 48px)`. Sections are separated by `96px`
of space, not by rules. Multi-column groups (problems, features) collapse to one column on
narrow screens; the figures re-flow their panels vertically.

## Shapes and Depth

Radii: **12px** panels, **8px** buttons and command fields, **4px** chips and the tag card.
Depth comes from the three surface steps and 1px hairlines. No heavy shadows.

## Components

- **Primary button:** gold fill, surface-coloured text, 8px radius, hover `#f0bd4a`.
- **Command field:** panel fill, hairline border, mono text, with a copy control.
- **Panel:** panel fill, hairline border, 12px radius.
- **Chip:** 4px radius, mono; approved chips use a gold thread border and gold text.
- **Tag card:** paper with ink text, 4px radius, used only in the review stage.

## Figures

Two figures explain the product: FIG. 1 (end-to-end suit flow, `FigFlow`) on the landing page
and FIG. 2 (drift and review, `FigDrift`) in the safety guide. Both are built from the shared
`FigFrame`, `Chip`, `TagCard` and `TerminalLine` components in `theme/figure/`.

- **Static first.** Server-rendered HTML shows every stage lit, nothing hidden. Without JavaScript the figure reads as a finished diagram. Animation only adds to it.
- **Stage controller** (`figure/timeline.ts`). A small state machine over a list of stages, each with a duration (FigFlow: Library 2.0 s, Create 3.0 s, Review 3.5 s, Wear 3.0 s, Any harness 2.5 s). It loops, holding the last stage 1.5 s. Stage tabs call `seek(index)`.
- **Pausing.** The loop pauses on hover, on focus within the figure, when offscreen (threshold 0.2) and when the tab is hidden. Pauses are reasons in a set, and the timer resumes with the time that remained when the last reason clears.
- **Cancel on seek.** Entering a stage cancels the running stage's animations and typing before the next starts, so a seek never leaves a half-played stage behind.
- **Reduced motion.** With `prefers-reduced-motion: reduce` the controller never starts: no loop, no typing, no reveals. The figure stays in the all-stages static state.
- **Copy.** Every command and output string in a figure comes from `figure/transcripts.ts`, captured from the real CLI. Nothing is invented.

## Motion

Motion is a progressive layer. The `motion` library is imported only on the client
(`await import("motion")` inside `onMounted`), so SSR and first paint never wait for it.

- **Reveals** (`landing/reveal.ts`, the `v-reveal` directive). Sections that start below the fold fade up 16px with a spring (`bounce: 0`, 0.7 s); marked children fade in over 0.5 s, staggered 0.06 s. Content already on screen at load is shown as rendered. The hidden state is applied from JavaScript only, never from server CSS, and a 3 s fallback clears it if `motion` fails to load.
- **Route changes.** A View Transition cross-fades the page in 200 ms with the `cubic-bezier(0.16, 1, 0.3, 1)` ease-out (`--ss-ease-out`); the nav bar has its own transition name and holds still. If the browser lacks the API or the route change stalls, the 3 s fallback releases it.
- **Figure motion** (`figure/flow-stages.ts`, `figure/drift-stages.ts`). Per-element animations run 0.35 to 1.2 s, with stagger steps of 0.07 to 0.22 s. Most use the shared ease-out; the exceptions are the longer flow-line draw (`easeInOut`), the counter (`easeOut`), and the linear flicker and scramble in FIG. 2.
- **Reduced motion.** No loops, no reveals, no typing, no view transitions.

## Brand files

- The landing page uses `website/public/site-header.svg`, an outlined lowercase wordmark and small suit. The docs pair `website/public/logo.png` with the site title.
- `website/public/favicon.svg` places the small suit on a rounded near-black tile with a 64 × 64 viewBox. The ICO includes 16, 32 and 48 px versions.
- `website/public/og.png` shows the chrome jacket beside the headline. To recreate the card, open `website/.vitepress/og-template.html` with `og-suit.png` alongside it. Use a 1200 × 630 viewport at 1× scale. Wait for the image and Google Fonts to load and for `document.fonts.ready` before taking the screenshot.

## Do and Don't

- Do reserve gold for the brand, primary actions, active or approved states and flow lines.
- Do keep paper for the tag card only.
- Do route every internal link through the VitePress base (`withBase` or link components).
- Don't add a light theme or a toggle.
- Don't hide content from server-rendered HTML; animate it in from the client.
- Don't add heavy shadows, extra accent colours, or serif display faces.
