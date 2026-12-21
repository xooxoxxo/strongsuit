<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import FigFrame from "./FigFrame.vue";
import Chip from "./Chip.vue";
import TagCard from "./TagCard.vue";
import TerminalLine from "./TerminalLine.vue";
import { flow, type TermLine } from "./transcripts";
import { createStageController, shouldAnimate, type PauseReason, type StageController, type StageSpec } from "./timeline";
import { runStage } from "./flow-stages";

const stages: StageSpec[] = [
  { id: "library", label: "LIBRARY", durationMs: 2000 },
  { id: "create", label: "CREATE", durationMs: 3000 },
  { id: "review", label: "REVIEW", durationMs: 3500 },
  { id: "wear", label: "WEAR", durationMs: 3000 },
  { id: "harness", label: "ANY HARNESS", durationMs: 2500 },
];
const PANEL_IDS = ["library", "create", "review", "wear", "harness"];

// Server-rendered state: every stage lit, nothing hidden, full counts, stamped.
const stage = ref<number | "all">("all");
const animated = ref(false);
const rowCount = flow.reviewRows.length;
const revealed = ref(rowCount);
const approved = ref(rowCount);
const stamped = ref(true);
const progress = ref(1);

const suitSkills = flow.suit.skills.length;
const suitMcp = flow.suit.mcp.length;
const countSkills = computed(() => Math.round(progress.value * suitSkills));
const countMcp = computed(() => Math.round(progress.value * suitMcp));

const inSuit = (kind: string, name: string) => (kind === "skill" ? flow.suit.skills : flow.suit.mcp).includes(name);
// The suit's MCP server is part of the library too, even where the capture sample omits it.
const libraryItems = computed(() => {
  const items = [...flow.library];
  for (const name of flow.suit.mcp) if (!items.some((c) => c.name === name)) items.push({ kind: "MCP server", name });
  return items;
});
const suitItems = computed(() => [
  ...flow.suit.skills.map((name) => ({ kind: "skill", name })),
  ...flow.suit.mcp.map((name) => ({ kind: "MCP server", name })),
]);

const at = computed(() => (stage.value === "all" ? Infinity : stage.value));
const chipState = (kind: string, name: string) => {
  if (inSuit(kind, name)) return at.value >= 1 ? "picked" : "dim";
  return stage.value !== "all" && at.value >= 3 ? "hidden" : "dim";
};
const panelClass = (i: number) => ({
  pending: animated.value && stage.value !== "all" && i > at.value,
  active: stage.value !== "all" && i === stage.value,
});

// Terminal: which lines each stage shows. The review capture has a bare prompt line and a
// prompt+answer line (a redraw artefact); both go together and the "✔ Approve …" line stays.
const reviewLines = flow.review.filter((l) => l.tone !== "out" || l.text.startsWith("Approve these"));
const stageLines: TermLine[][] = [[{ text: "$ _", tone: "cmd" }], flow.create, reviewLines, flow.run, flow.runCodex];
const terminalLines = computed<TermLine[]>(() =>
  stage.value === "all" ? stageLines.map((l) => l[0]) : stageLines[stage.value],
);

// ---- client animation -------------------------------------------------------
const root = ref<HTMLElement | null>(null);
let controller: StageController | null = null;
let motion: typeof import("motion") | null = null;
let token = 0;
const running: { stop(): void }[] = [];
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
  stage.value = i;
  revealed.value = approved.value = i > 2 ? rowCount : 0;
  stamped.value = i > 2;
  progress.value = i >= 4 ? 1 : 0;
  await nextTick();
  if (mine !== token || !motion || !root.value) return;
  runStage(i, {
    root: root.value,
    motion,
    rowCount,
    track: (c) => running.push(c),
    later: (fn, ms) => timers.push(setTimeout(fn, ms)),
    set: {
      revealed: (n) => (revealed.value = n),
      approved: (n) => (approved.value = n),
      stamped: (on) => (stamped.value = on),
      counts: (p) => (progress.value = p),
    },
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
  const pair = (r: PauseReason, start: string, end: string, target: EventTarget = el) => {
    on(target, start, () => ctrl.pause(r));
    on(target, end, () => ctrl.resume(r));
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
</script>

<template>
  <div ref="root" class="figflow">
    <FigFrame figure="1" title="END-TO-END SUIT FLOW" :stages="stages" :active="stage" @seek="seek">
      <template #meta>writing@{{ flow.suit.digest }}</template>

      <div class="stages" data-stages>
        <span class="thread" aria-hidden="true"></span>
        <span class="pulse" aria-hidden="true" data-pulse data-anim></span>

        <!-- 1 LIBRARY -->
        <section class="panel" :class="panelClass(0)" :data-panel="PANEL_IDS[0]" data-lib aria-label="Library">
          <h3 class="label"><span>1 LIBRARY</span><i class="dot" /></h3>
          <div class="chips">
            <Chip
              v-for="c in libraryItems"
              :key="c.kind + c.name"
              :kind="c.kind"
              :name="c.name"
              :state="chipState(c.kind, c.name)"
              data-chip
              data-anim
              :data-key="`${c.kind}:${c.name}`"
              :data-pick="inSuit(c.kind, c.name) ? '' : undefined"
            />
          </div>
        </section>

        <!-- 2 CREATE -->
        <section class="panel" :class="panelClass(1)" :data-panel="PANEL_IDS[1]" aria-label="Create">
          <h3 class="label"><span>2 CREATE</span><i class="dot" /></h3>
          <div class="frame" data-frame data-anim>
            <div class="frame-name">suit: {{ flow.suit.name }}</div>
            <div class="frame-chips">
              <Chip
                v-for="c in suitItems"
                :key="c.kind + c.name"
                :kind="c.kind"
                :name="c.name"
                state="picked"
                data-fchip
                data-anim
                :data-key="`${c.kind}:${c.name}`"
              />
            </div>
          </div>
          <div class="small">{{ suitItems.length }} selected</div>
        </section>

        <!-- 3 REVIEW -->
        <section class="panel" :class="panelClass(2)" :data-panel="PANEL_IDS[2]" aria-label="Review">
          <h3 class="label"><span>3 REVIEW</span><i class="dot" /></h3>
          <div data-tag data-anim>
            <TagCard
              :rows="flow.reviewRows"
              :revealed="revealed"
              :approved-count="approved"
              :digest="flow.suit.digest"
              :stamped="stamped"
            />
          </div>
        </section>

        <!-- 4 WEAR -->
        <section class="panel" :class="panelClass(3)" :data-panel="PANEL_IDS[3]" aria-label="Wear">
          <h3 class="label"><span>4 WEAR</span><i class="dot" /></h3>
          <div class="session" data-session data-anim>
            <div class="session-name">session</div>
            <div class="counts">+{{ countSkills }} skills +{{ countMcp }} MCP · {{ flow.suit.tokens }}</div>
            <div class="small">hidden: {{ flow.hidden.skills }} skills, {{ flow.hidden.mcp }} MCP servers</div>
            <div class="small gold">global untouched</div>
          </div>
        </section>

        <!-- 5 ANY HARNESS -->
        <section class="panel" :class="panelClass(4)" :data-panel="PANEL_IDS[4]" aria-label="Any harness">
          <h3 class="label"><span>5 ANY HARNESS</span><i class="dot" /></h3>
          <div class="harness" :class="{ 'at-codex': at >= 4 }">
            <span class="seg">claude</span><span class="bar">|</span><span class="seg">codex</span>
            <span class="marker" data-marker data-anim aria-hidden="true"></span>
          </div>
          <div class="small" data-harness-body data-anim>
            same suit, re-dressed
            <div class="counts">+{{ flow.suit.skills.length }} skills +{{ flow.suit.mcp.length }} MCP · {{ flow.suit.tokens }}</div>
          </div>
        </section>
      </div>

      <template #terminal>
        <TerminalLine :lines="terminalLines" :typing="animated && stage !== 'all'" />
      </template>
    </FigFrame>
  </div>
</template>

<style scoped>
.figflow {
  margin: 0 auto;
  width: 100%;
  max-width: 1200px;
}
.stages {
  position: relative;
  display: grid;
  gap: 14px;
  padding-left: 26px;
}
.thread {
  position: absolute;
  left: 7px;
  top: 0;
  bottom: 0;
  width: 1px;
  background: linear-gradient(var(--ss-thread), var(--ss-gold-deep), var(--ss-thread));
}
.pulse {
  position: absolute;
  left: 3px;
  top: 0;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--ss-gold);
  box-shadow: 0 0 14px var(--ss-gold);
  opacity: 0;
  z-index: 3;
  pointer-events: none;
}
.panel {
  position: relative;
  min-width: 0;
  background: var(--ss-panel-high);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-panel);
  padding: 12px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  transition: border-color 0.6s var(--ss-ease-out);
}
.panel > * {
  transition: opacity 0.6s var(--ss-ease-out);
}
.panel::before {
  content: "";
  position: absolute;
  left: -23px;
  top: 17px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ss-gold);
}
.panel.pending > * {
  opacity: 0.28;
}
.panel.active {
  border-color: var(--ss-gold-deep);
}
.label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin: 0;
  font: 400 0.68rem/1.4 var(--ss-font-mono);
  letter-spacing: 0.1em;
  color: var(--ss-text);
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ss-gold);
}
.chips,
.frame-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.frame {
  border: 1px solid var(--ss-thread);
  border-radius: var(--ss-radius-chip);
  background: var(--ss-surface);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.frame-name,
.session-name {
  font: 400 0.7rem/1.4 var(--ss-font-mono);
  color: var(--ss-text);
}
.small {
  font: 400 0.68rem/1.5 var(--ss-font-mono);
  color: var(--ss-text-body);
  overflow-wrap: anywhere;
}
.small.gold,
.counts {
  color: var(--ss-gold);
}
.counts {
  font: 400 0.74rem/1.5 var(--ss-font-mono);
  overflow-wrap: anywhere;
}
.session {
  border: 1px solid var(--ss-thread);
  border-radius: var(--ss-radius-chip);
  background: var(--ss-surface);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.harness {
  position: relative;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-chip);
  background: var(--ss-surface);
  font: 400 0.74rem/1 var(--ss-font-mono);
  color: var(--ss-text);
}
.seg {
  position: relative;
  z-index: 1;
  padding: 9px 4px;
  text-align: center;
}
.bar {
  color: var(--ss-text-body);
  position: relative;
  z-index: 1;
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
}
.at-codex .marker {
  left: 50%;
}

@media (min-width: 900px) {
  .stages {
    grid-template-columns: 1.7fr 1.15fr 1.45fr 1.15fr 1fr;
    align-items: start;
    padding-left: 0;
    gap: 16px;
  }
  .thread {
    left: 0;
    right: 0;
    top: 23px;
    bottom: auto;
    width: auto;
    height: 1px;
    background: linear-gradient(90deg, var(--ss-thread), var(--ss-gold-deep), var(--ss-thread));
  }
  .pulse {
    left: 0;
    top: 19.5px;
  }
  .panel::before {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .panel,
  .panel :deep(*) {
    transition: none !important;
  }
}
</style>
