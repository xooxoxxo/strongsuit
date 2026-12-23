<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import { withBase } from "vitepress";
import FigFlow from "../figure/FigFlow.vue";
import TerminalLine from "../figure/TerminalLine.vue";
import TagCard from "../figure/TagCard.vue";
import { flow, type TermLine } from "../figure/transcripts";
import CommandField from "./CommandField.vue";
import { vReveal } from "./reveal";
import { SUPPORT_URL } from "../../site-constants";

const GITHUB = "https://github.com/xooxoxxo/strongsuit";
const INSTALL = "npm install -g strongsuit";
const rowCount = flow.reviewRows.length;

// Server-rendered state is the finished state; entry animations replay it on the client.
const runLines = ref<TermLine[]>(flow.run);
const typing = ref(false);
const reviewShown = ref(rowCount);
const reviewApproved = ref(rowCount);
const stamped = ref(true);
const harness = ref<"claude" | "codex">("codex");
const harnessLines = ref<TermLine[]>(flow.runCodex);

const timers: ReturnType<typeof setTimeout>[] = [];
const later = (fn: () => void, ms: number) => timers.push(setTimeout(fn, ms));
onBeforeUnmount(() => timers.splice(0).forEach(clearTimeout));

const enterRun = () => {
  typing.value = true;
  runLines.value = [...flow.run];
};
const enterReview = () => {
  reviewShown.value = reviewApproved.value = 0;
  stamped.value = false;
  for (let i = 1; i <= rowCount; i++) {
    later(() => (reviewShown.value = i), 250 * i);
    later(() => (reviewApproved.value = i), 250 * i + 350);
  }
  later(() => (stamped.value = true), 250 * rowCount + 700);
};
const enterHarness = () => {
  harness.value = "claude";
  harnessLines.value = [...flow.run];
  later(() => {
    harness.value = "codex";
    harnessLines.value = [...flow.runCodex];
  }, 900);
};

const panels = [
  {
    id: "run",
    title: "One session, one suit",
    body: "suit run writing launches a single session wearing exactly that suit: its skills, its MCP servers, its hooks. Your global config is never written, and suit resume brings a conversation back in the suit it was born with.",
  },
  {
    id: "review",
    title: "Reviewed before it runs",
    body: "A suit runs only once you've reviewed it. Your own skills pass on their own; anything that starts a process or widens permissions is risk-classed and asks you first. Approval pins the exact bytes you reviewed. A change to anything that starts a process waits for your review, and until then the session uses the version you approved.",
  },
  {
    id: "harness",
    title: "One library, two harnesses",
    body: "Everything you own stays in the library; nothing is ever deleted. The same suit runs on Claude Code or Codex. Hooks stay on Claude Code.",
  },
];
const problems = [
  "Every skill you install loads its description into every session, whether the task needs it or not.",
  "MCP servers, plugins and hooks pile up until nobody can say what is active right now.",
  "A suit from the internet can bring a hook that runs on your machine the moment an event fires.",
];
const steps = [
  { n: "01", name: "Create", cmd: "suit new coding --skills docx,pptx" },
  { n: "02", name: "Review", cmd: "suit review coding" },
  { n: "03", name: "Wear", cmd: "suit run coding" },
];
const proof = [
  { text: "Isolation measured, not assumed: codeword and tool-count probes, method published.", href: `${GITHUB}/blob/main/docs/session-isolation.md`, external: true },
  { text: "Every safety guard mutation-tested.", href: withBase("/guide/safety"), external: false },
  { text: "Open source, MIT licensed.", href: `${GITHUB}/blob/main/LICENSE`, external: true },
];
</script>

<template>
  <div class="ss">
    <header class="bar">
      <div class="wrap bar-in">
        <a class="mark" :href="withBase('/')">
          <img :src="withBase('/site-header.svg')" alt="strongsuit" width="130" height="24" />
        </a>
        <nav class="links" aria-label="Main">
          <a :href="withBase('/guide/getting-started')">Docs</a>
          <a :href="withBase('/reference/commands')">Commands</a>
          <a :href="GITHUB">GitHub</a>
        </nav>
        <a class="btn btn-sm" :href="withBase('/guide/getting-started')">Get started</a>
      </div>
    </header>

    <main>
      <section class="hero wrap">
        <p class="eyebrow">For Claude Code and Codex</p>
        <h1>Dress your agent for the occasion.</h1>
        <p class="sub">
          Keep every skill, MCP server, plugin and hook you own in one library. Put on only what a task needs, for one
          session. Nothing global changes. Nothing remote runs unreviewed.
        </p>
        <div class="cta">
          <a class="btn" :href="withBase('/guide/getting-started')">Get started</a>
          <CommandField :command="INSTALL" />
        </div>
        <p class="note">
          Describes the next release. 1.0.0 on npm has the old commands —
          <a :href="`${GITHUB}/blob/main/RELEASE-NOTES.md`">release notes</a>
        </p>
        <div class="fig"><FigFlow /></div>
      </section>

      <section v-reveal class="section wrap">
        <p class="label">01 // PROBLEM</p>
        <h2>Your agent wears everything you've ever installed.</h2>
        <ul class="problems">
          <li v-for="p in problems" :key="p" data-reveal-child>{{ p }}</li>
        </ul>
      </section>

      <section v-reveal class="section wrap">
        <p class="label">02 // WHAT A SUIT DOES</p>
        <h2>What a suit does.</h2>
        <div class="panels">
          <article v-for="p in panels" :key="p.id" v-reveal="{ onEnter: p.id === 'run' ? enterRun : p.id === 'review' ? enterReview : enterHarness }" class="card">
            <h3>{{ p.title }}</h3>
            <p>{{ p.body }}</p>
            <div class="art">
              <TerminalLine v-if="p.id === 'run'" :lines="runLines" :typing="typing" />
              <TagCard v-else-if="p.id === 'review'" :rows="flow.reviewRows" :revealed="reviewShown" :approved-count="reviewApproved" :digest="`${flow.suit.name}@${flow.suit.digest}`" :stamped="stamped" />
              <template v-else>
                <div class="toggle" :class="{ codex: harness === 'codex' }">
                  <span class="seg">claude</span><span class="bar-sep">|</span><span class="seg">codex</span>
                  <span class="marker" aria-hidden="true"></span>
                </div>
                <TerminalLine :lines="harnessLines" :typing="false" />
              </template>
            </div>
            <a v-if="p.id === 'review'" class="more" :href="withBase('/guide/safety#fig-2-drift')">See what happens when a suit changes →</a>
            <a v-if="p.id === 'harness'" class="more muted" :href="withBase('/guide/codex')">Codex has limits →</a>
          </article>
        </div>
      </section>

      <section v-reveal class="section wrap">
        <p class="label">03 // WORKFLOW</p>
        <ol class="steps">
          <li v-for="s in steps" :key="s.n" data-reveal-child>
            <span class="n">{{ s.n }}</span>
            <span class="name">{{ s.name }}</span>
            <code>{{ s.cmd }}</code>
          </li>
        </ol>
      </section>

      <section v-reveal class="section wrap">
        <ul class="proof">
          <li v-for="p in proof" :key="p.text" data-reveal-child>
            <a :href="p.href">{{ p.text }}</a>
          </li>
        </ul>
        <p class="fine">Token counts are estimates (bytes ÷ 4). A bare claude --resume drops the suit's MCP servers; use suit resume.</p>
      </section>

      <section v-reveal class="band">
        <div class="wrap band-in">
          <h2>Wear one suit today.</h2>
          <CommandField :command="INSTALL" />
          <p class="note">
            Describes the next release. 1.0.0 on npm has the old commands —
            <a :href="`${GITHUB}/blob/main/RELEASE-NOTES.md`">release notes</a>
          </p>
          <a class="more" :href="withBase('/guide/getting-started')">Read the guide</a>
        </div>
      </section>
    </main>

    <footer class="foot">
      <div class="wrap foot-in">
        <span class="mono">strongsuit · MIT</span>
        <nav class="links" aria-label="Footer">
          <a :href="withBase('/guide/getting-started')">Docs</a>
          <a :href="withBase('/reference/commands')">Commands</a>
          <a :href="GITHUB">GitHub</a>
          <a v-if="SUPPORT_URL" :href="SUPPORT_URL" rel="noopener">Support the maintainer</a>
        </nav>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.ss {
  min-height: 100vh;
  background: var(--ss-surface);
  color: var(--ss-text-body);
  font-family: var(--ss-font-body);
  font-size: 1rem;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
.wrap {
  width: 100%;
  max-width: calc(1200px + 2 * clamp(20px, 5vw, 48px));
  margin: 0 auto;
  padding-inline: clamp(20px, 5vw, 48px);
}
a {
  color: inherit;
  text-decoration: none;
}
a:focus-visible {
  outline: 2px solid var(--ss-gold);
  outline-offset: 2px;
  border-radius: 4px;
}
.mono,
code {
  font-family: var(--ss-font-mono);
}

/* top bar */
.bar {
  position: sticky;
  top: 0;
  z-index: 10;
  background: color-mix(in srgb, var(--ss-surface) 82%, transparent);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--ss-hair);
}
.bar-in {
  display: flex;
  align-items: center;
  gap: 24px;
  height: 64px;
}
.mark {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  margin-right: auto;
}
.links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  font-size: 0.9rem;
}
.links a {
  transition: color 0.15s;
}
.links a:hover {
  color: var(--ss-text);
}
.bar .links {
  display: none;
}
@media (min-width: 640px) {
  .bar .links {
    display: flex;
  }
}

/* buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 46px;
  padding: 0 24px;
  background: var(--ss-gold);
  color: var(--ss-surface);
  font: 600 0.95rem/1 var(--ss-font-display);
  border-radius: var(--ss-radius-control);
  transition: background-color 0.15s;
}
.btn:hover {
  background: var(--ss-gold-hover);
}
.btn-sm {
  height: 36px;
  padding: 0 16px;
  font-size: 0.85rem;
}

/* hero */
.hero {
  padding-top: clamp(56px, 9vw, 112px);
  padding-bottom: 64px;
}
.eyebrow {
  margin: 0 0 20px;
  font: 400 0.75rem/1 var(--ss-font-mono);
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--ss-text-body);
}
h1 {
  margin: 0;
  max-width: 14ch;
  font: 700 clamp(2.6rem, 7.4vw, 5.6rem) / 1.02 var(--ss-font-display);
  letter-spacing: -0.035em;
  border: 0;
  padding: 0;
  background: linear-gradient(180deg, #f6f3ea 0%, #d6d3cb 38%, #a9a49a 62%, #8a8478 100%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.sub {
  max-width: 60ch;
  margin: 28px 0 0;
  font-size: clamp(1.02rem, 1.6vw, 1.2rem);
  color: var(--ss-text-body);
}
.cta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
  margin-top: 36px;
}
.note {
  margin: 16px 0 0;
  font-size: 0.82rem;
  color: color-mix(in srgb, var(--ss-text-body) 80%, transparent);
}
.note a,
.proof a,
.more {
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 4px;
  transition: text-decoration-color 0.15s, color 0.15s;
}
.note a {
  color: var(--ss-text);
}
.note a:hover,
.proof a:hover,
.more:hover {
  text-decoration-color: currentColor;
}
.fig {
  margin-top: clamp(48px, 7vw, 80px);
}

/* sections */
.section {
  padding-top: 96px;
}
.label {
  margin: 0 0 16px;
  font: 400 0.75rem/1 var(--ss-font-mono);
  letter-spacing: 0.14em;
  color: var(--ss-text-body);
}
h2 {
  margin: 0;
  max-width: 24ch;
  border: 0;
  padding: 0;
  font: 600 clamp(1.9rem, 4vw, 3rem) / 1.1 var(--ss-font-display);
  letter-spacing: -0.025em;
  color: var(--ss-text);
}
.problems {
  list-style: none;
  margin: 40px 0 0;
  padding: 0;
  display: grid;
  gap: 16px;
}
.problems li {
  padding: 20px 22px;
  background: var(--ss-panel);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-panel);
}
.panels {
  display: grid;
  gap: 16px;
  margin-top: 40px;
}
.card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 24px;
  background: var(--ss-panel);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-panel);
  min-width: 0;
}
.card h3 {
  margin: 0;
  font: 600 1.25rem/1.25 var(--ss-font-display);
  letter-spacing: -0.01em;
  color: var(--ss-text);
}
.card p {
  margin: 0;
  font-size: 0.95rem;
}
.art {
  margin-top: auto;
  padding: 14px;
  background: var(--ss-surface);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-control);
}
.more {
  font-size: 0.9rem;
  color: var(--ss-text);
}
.more.muted {
  color: var(--ss-text-body);
}
.toggle {
  position: relative;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  margin-bottom: 12px;
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-chip);
  font: 400 0.74rem/1 var(--ss-font-mono);
  color: var(--ss-text);
}
.toggle .seg {
  position: relative;
  z-index: 1;
  padding: 9px 4px;
  text-align: center;
}
.bar-sep {
  position: relative;
  z-index: 1;
  color: var(--ss-text-body);
}
.marker {
  position: absolute;
  top: -1px;
  bottom: -1px;
  left: -1px;
  width: calc(50% + 1px);
  border: 1px solid var(--ss-gold);
  border-radius: var(--ss-radius-chip);
  background: color-mix(in srgb, var(--ss-gold) 12%, transparent);
  transition: left 0.5s var(--ss-ease-out);
}
.toggle.codex .marker {
  left: 50%;
}

/* workflow */
.steps {
  list-style: none;
  margin: 40px 0 0;
  padding: 0;
  display: grid;
  gap: 16px;
}
.steps li {
  display: grid;
  gap: 8px;
  padding: 22px;
  border-top: 1px solid var(--ss-thread);
}
.steps .n {
  font: 400 0.75rem/1 var(--ss-font-mono);
  color: var(--ss-text-body);
  letter-spacing: 0.1em;
}
.steps .name {
  font: 600 1.4rem/1.2 var(--ss-font-display);
  color: var(--ss-text);
}
.steps code {
  font-size: 0.85rem;
  color: var(--ss-text-body);
  overflow-wrap: anywhere;
}

/* proof */
.proof {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  border-top: 1px solid var(--ss-hair);
}
.proof li {
  padding: 20px 0;
  border-bottom: 1px solid var(--ss-hair);
}
.proof a {
  color: var(--ss-text);
}
.fine {
  margin: 24px 0 0;
  font-size: 0.82rem;
  color: color-mix(in srgb, var(--ss-text-body) 80%, transparent);
}

/* closing band */
.band {
  margin-top: 96px;
  padding: 80px 0;
  background: var(--ss-panel);
  border-block: 1px solid var(--ss-hair);
}
.band .note {
  margin: -8px 0 0;
}
.band-in {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 24px;
}

/* footer */
.foot {
  padding: 32px 0;
}
.foot-in {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 16px;
  font-size: 0.85rem;
}

@media (min-width: 900px) {
  .problems,
  .steps {
    grid-template-columns: repeat(3, 1fr);
  }
  .proof {
    grid-template-columns: repeat(3, 1fr);
    border-bottom: 1px solid var(--ss-hair);
  }
  .proof li {
    padding: 24px 28px;
    border-bottom: 0;
    border-left: 1px solid var(--ss-hair);
  }
  .proof li:first-child {
    padding-left: 0;
    border-left: 0;
  }
  .panels {
    grid-template-columns: repeat(3, 1fr);
    align-items: stretch;
  }
}
@media (max-width: 640px) {
  /* 44px tap targets on phones */
  .more,
  .btn-sm,
  .foot .links a {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
  }
  .btn-sm {
    justify-content: center;
  }
  .section {
    padding-top: 64px;
  }
  .band {
    margin-top: 64px;
    padding: 56px 0;
  }
}
</style>
