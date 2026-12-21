<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import type { TermLine } from "./transcripts";

const props = defineProps<{ lines: TermLine[]; typing: boolean }>();

const MS_PER_CHAR = 28;
/** null = show everything; a number = characters of the first line typed so far */
const typed = ref<number | null>(null);
let timer: ReturnType<typeof setInterval> | null = null;

const stop = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

watch(
  () => props.lines,
  (lines) => {
    stop();
    const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!props.typing || reduced || !lines.length) {
      typed.value = null;
      return;
    }
    const total = lines[0].text.length;
    typed.value = 0;
    timer = setInterval(() => {
      const next = (typed.value ?? 0) + 1;
      if (next >= total) {
        typed.value = null;
        stop();
      } else typed.value = next;
    }, MS_PER_CHAR);
  },
);
onBeforeUnmount(stop);

const textOf = (l: TermLine, i: number) => (i === 0 && typed.value !== null ? l.text.slice(0, typed.value) : l.text);
</script>

<template>
  <div class="term" role="group" aria-label="Terminal output">
    <template v-for="(l, i) in lines" :key="i">
      <div v-if="typed === null || i === 0" class="ln" :class="l.tone ?? 'out'">
        <span>{{ textOf(l, i) }}</span><span v-if="i === 0 && typed !== null" class="caret" aria-hidden="true"></span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.term {
  font: 400 0.76rem/1.55 var(--ss-font-mono);
  color: var(--ss-text-body);
  min-height: 12.4em;
  overflow-wrap: anywhere;
}
.ln {
  white-space: pre-wrap;
}
.cmd {
  color: var(--ss-text);
}
.ok {
  color: var(--ss-gold);
}
.warn {
  color: var(--ss-gold-hover);
}
.err {
  color: var(--ss-error);
}
.dim {
  opacity: 0.6;
}
.caret {
  display: inline-block;
  width: 0.55em;
  height: 1em;
  margin-left: 1px;
  vertical-align: text-bottom;
  background: var(--ss-gold);
}
</style>
