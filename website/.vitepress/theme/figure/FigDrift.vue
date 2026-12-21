<script setup lang="ts">
import { computed, ref } from "vue";
import FigFrame from "./FigFrame.vue";
import Chip from "./Chip.vue";
import TerminalLine from "./TerminalLine.vue";
import { drift, flow, type TermLine } from "./transcripts";
import type { StageSpec } from "./timeline";
import { useFigure } from "./useFigure";
import { runDriftStage } from "./drift-stages";

const stages: StageSpec[] = [
  { id: "pinned", label: "PINNED", durationMs: 2000 },
  { id: "change", label: "CHANGED", durationMs: 2500 },
  { id: "held", label: "HELD", durationMs: 2500 },
  { id: "review", label: "REVIEW", durationMs: 2500 },
  { id: "rerun", label: "RUNS NEW", durationMs: 2000 },
];

// Server-rendered state: every stage lit, nothing hidden.
const stage = ref<number | "all">("all");
const scramble = ref<number | null>(null);
const at = computed(() => (stage.value === "all" ? Infinity : stage.value));
const isAll = computed(() => stage.value === "all");

const skills = flow.suit.skills;
const server = drift.changedItem.replace(/^mcp:/, "");

// The server definition, as `suit review` prints it: marker (' ', '-', '+') and text per line.
interface DefLine { mark: " " | "-" | "+"; text: string }
const definition: DefLine[] = drift.review.flatMap((l) => {
  const m = /^ {4}([-+ ]) \|(.*)$/.exec(l.text);
  return m ? [{ mark: m[1] as DefLine["mark"], text: m[2] }] : [];
});
// before the change: the old lines; while it waits: the diff; once approved: the new lines only
const visibleDef = computed(() =>
  definition.filter((d) => (isAll.value ? true : at.value < 1 ? d.mark !== "+" : at.value >= 3 ? d.mark !== "-" : true)),
);
const marked = computed(() => changed.value);

// Digest on disk: the new one from the change stage on (scrambles while it settles).
const HEX = "0123456789abcdef";
const diskDigest = computed(() => {
  if (at.value < 1) return drift.oldDigest;
  const p = scramble.value;
  if (p === null) return drift.newDigest;
  return [...drift.newDigest].map((c, i) => (p > (i + 1) / drift.newDigest.length ? c : HEX[(i * 7 + Math.floor(p * 97)) % 16])).join("");
});
const changed = computed(() => at.value >= 1 && at.value < 3 || isAll.value);
const waiting = computed(() => at.value >= 1 && at.value < 3);

const showOldStamp = computed(() => at.value < 4 || isAll.value);
const showNewStamp = computed(() => at.value >= 4);
const snapshot = computed(() => at.value >= 2 && at.value < 3 || isAll.value);

// Terminal: what each stage shows. "all" picks the key lines from every capture.
const idle: TermLine[] = [{ text: "$ _", tone: "cmd" }];
const stageLines: TermLine[][] = [idle, idle, drift.heldRun, drift.review, drift.rerun];
const allLines: TermLine[] = [
  drift.heldRun[0],
  drift.heldRun[1],
  drift.heldRun[drift.heldRun.length - 1],
  drift.review[0],
  ...drift.review.slice(-2),
  drift.rerun[0],
  drift.rerun[1],
];
const terminalLines = computed<TermLine[]>(() => (stage.value === "all" ? allLines : stageLines[stage.value]));

// ---- client animation -------------------------------------------------------
const root = ref<HTMLElement | null>(null);

const { animated, seek } = useFigure(
  root,
  stages,
  (i) => {
    stage.value = i;
    scramble.value = null;
  },
  (i, ctx) => runDriftStage(i, { ...ctx, set: { scramble: (p) => (scramble.value = p) } }),
);
</script>

<template>
  <div id="fig-2-drift" ref="root" class="figdrift">
    <FigFrame figure="2" title="DRIFT" :stages="stages" :active="stage" @seek="seek">
      <template #meta>writing · {{ drift.changedItem }}</template>

      <div class="grid">
        <!-- the session: only ever what was reviewed -->
        <section class="box session" data-sess aria-label="Session">
          <p class="label">
            <span>SESSION · suit: {{ flow.suit.name }}</span>
            <span v-if="snapshot" class="tag" data-snap data-anim>reviewed snapshot</span>
          </p>
          <div class="chips">
            <Chip v-for="s in skills" :key="s" kind="skill" :name="s" state="picked" data-chip data-anim />
            <Chip kind="MCP server" :name="server" state="picked" data-chip data-arxiv data-anim />
          </div>
          <div class="stamps">
            <div class="stamp" :class="{ old: isAll }" data-stamp data-anim v-if="showOldStamp">
              pinned {{ flow.suit.name }}@{{ drift.oldDigest }}
            </div>
            <div class="stamp" v-if="showNewStamp || isAll" data-stamp-new data-anim>
              pinned {{ flow.suit.name }}@{{ drift.newDigest }}
            </div>
          </div>
          <div v-if="!isAll && at >= 3" class="approved" data-approved data-anim>approved: pins the changed copy</div>
        </section>

        <span class="bridge" aria-hidden="true"></span>

        <!-- the server definition on disk: what can change -->
        <section class="box disk" data-disk data-anim aria-label="On disk">
          <p class="label">
            <span>ON DISK · {{ drift.changedItem }}</span>
            <span v-if="waiting || isAll" class="tag err" data-wait data-anim>waiting for review</span>
          </p>
          <div class="slot" data-slot>
            <span v-if="at < 3 || isAll" class="chg" :class="{ changed: changed }">
              <Chip kind="MCP server" :name="server" :state="changed ? 'lit' : 'picked'" data-chip data-anim />
            </span>
            <span v-else class="gone">approved copy moved into the session</span>
          </div>
          <pre class="def" :class="{ changed }"><template v-for="(d, i) in visibleDef" :key="i"><span
            class="dl"
            :class="{ add: d.mark === '+' && marked, del: d.mark === '-' && marked }"
            :data-changed="d.mark !== ' ' && at >= 1 ? '' : undefined"
            :data-anim="d.mark !== ' ' ? '' : undefined"
          >{{ marked ? d.mark : " " }}{{ d.text }}
</span></template></pre>
          <div class="sum" :class="{ bad: changed }">
            suit now {{ flow.suit.name }}@{{ diskDigest }}
            <span v-if="at >= 1 && at < 3 || isAll" class="mismatch" data-mismatch data-anim>≠ pinned {{ flow.suit.name }}@{{ drift.oldDigest }}</span>
          </div>
        </section>
      </div>

      <template #terminal>
        <TerminalLine :lines="terminalLines" :typing="animated && stage !== 'all'" />
      </template>
    </FigFrame>
    <p class="caption">
      Approval pins the exact bytes you reviewed. A change to an MCP server waits for your review; until then,
      sessions use the version you approved.
      <span class="muted">Describes the next release.</span>
    </p>
  </div>
</template>

<style scoped>
.figdrift {
  margin: 28px auto;
  width: 100%;
  max-width: 1200px;
  scroll-margin-top: 80px;
}
.grid {
  display: grid;
  gap: 14px;
  align-items: start;
}
.box {
  position: relative;
  min-width: 0;
  background: var(--ss-panel-high);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-panel);
  padding: 12px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.session {
  border-color: var(--ss-thread);
}
.label {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 6px 10px;
  margin: 0;
  font: 400 0.68rem/1.4 var(--ss-font-mono);
  letter-spacing: 0.1em;
  color: var(--ss-text);
}
.tag {
  padding: 2px 6px;
  border: 1px solid var(--ss-gold);
  border-radius: var(--ss-radius-chip);
  color: var(--ss-gold);
  letter-spacing: 0.06em;
}
.tag.err {
  border-color: var(--ss-error);
  color: var(--ss-error);
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.stamps {
  display: grid;
  gap: 4px;
}
.stamp {
  justify-self: start;
  padding: 3px 8px;
  border: 1px solid var(--ss-gold);
  border-radius: var(--ss-radius-chip);
  color: var(--ss-gold);
  font: 400 0.7rem/1.4 var(--ss-font-mono);
  letter-spacing: 0.04em;
}
.stamp.old {
  border-color: var(--ss-thread);
  color: var(--ss-text-body);
  text-decoration: line-through;
  text-decoration-color: var(--ss-hair);
}
.approved {
  font: 400 0.68rem/1.5 var(--ss-font-mono);
  color: var(--ss-gold);
}
.bridge {
  position: relative;
  height: 24px;
  margin: -4px 0;
}
.bridge::before {
  content: "";
  position: absolute;
  left: 18px;
  top: 0;
  bottom: 0;
  width: 1px;
  background: linear-gradient(var(--ss-gold-deep), var(--ss-thread));
}
.slot {
  min-height: 1.9em;
  display: flex;
  align-items: center;
  font: 400 0.68rem/1.5 var(--ss-font-mono);
  color: var(--ss-text-body);
}
.gone {
  opacity: 0.7;
}
.chg.changed :deep(.chip) {
  color: var(--ss-error);
  border-color: var(--ss-error);
  background: var(--ss-surface);
  box-shadow: none;
}
.def {
  margin: 0;
  padding: 10px;
  background: var(--ss-surface);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-chip);
  font: 400 0.72rem/1.55 var(--ss-font-mono);
  color: var(--ss-text-body);
  overflow-x: auto;
  white-space: pre;
}
.def.changed {
  border-color: color-mix(in srgb, var(--ss-error) 55%, transparent);
}
.dl {
  display: inline;
}
.dl.add {
  color: var(--ss-error);
}
.dl.del {
  color: var(--ss-error);
  opacity: 0.55;
}
.sum {
  font: 400 0.7rem/1.5 var(--ss-font-mono);
  color: var(--ss-text-body);
  overflow-wrap: anywhere;
}
.sum.bad {
  color: var(--ss-error);
}
.mismatch {
  margin-left: 8px;
  color: var(--ss-text-body);
}
.caption {
  margin: 18px 0 0;
  max-width: 62ch;
  color: var(--ss-text-body);
  font-size: 0.92rem;
  line-height: 1.6;
}
.muted {
  display: block;
  margin-top: 4px;
  opacity: 0.6;
  font-size: 0.8rem;
}

@media (min-width: 900px) {
  .grid {
    grid-template-columns: 1fr 48px 1fr;
    gap: 0;
  }
  .bridge {
    margin: 56px 0 0;
    align-self: start;
    height: 1px;
  }
  .bridge::before {
    left: 0;
    right: 0;
    top: 50%;
    bottom: auto;
    width: auto;
    height: 1px;
    background: linear-gradient(90deg, var(--ss-gold-deep), var(--ss-thread));
  }
}
</style>
