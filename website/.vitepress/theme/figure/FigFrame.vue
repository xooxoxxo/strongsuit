<script setup lang="ts">
import type { StageSpec } from "./timeline";

defineProps<{ figure: string; title: string; stages: StageSpec[]; active: number | "all" }>();
defineEmits<{ seek: [index: number] }>();
</script>

<template>
  <figure class="fig">
    <div class="bar">
      <figcaption class="cap">FIG. {{ figure }} // {{ title }}</figcaption>
      <span class="meta"><slot name="meta" /></span>
    </div>
    <div class="drawing"><slot /></div>
    <div class="steps" role="group" aria-label="Stages">
      <button
        v-for="(s, i) in stages"
        :key="s.id"
        type="button"
        class="step"
        :class="{ lit: active === 'all' || active === i, current: active === i }"
        :aria-pressed="active === i"
        @click="$emit('seek', i)"
      >
        {{ i + 1 }} {{ s.label }}
      </button>
    </div>
    <div class="terminal"><slot name="terminal" /></div>
  </figure>
</template>

<style scoped>
.fig {
  position: relative;
  margin: 0;
  background: var(--ss-panel);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-panel);
  isolation: isolate;
}
/* faint fine grid that fades at the edges */
.fig::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: inherit;
  background-image: linear-gradient(var(--ss-hair) 1px, transparent 1px),
    linear-gradient(90deg, var(--ss-hair) 1px, transparent 1px);
  background-size: 24px 24px;
  opacity: 0.35;
  -webkit-mask-image: radial-gradient(ellipse at center, #000 35%, transparent 80%);
  mask-image: radial-gradient(ellipse at center, #000 35%, transparent 80%);
  pointer-events: none;
}
/* soft gold under-glow */
.fig::after {
  content: "";
  position: absolute;
  left: 10%;
  right: 10%;
  bottom: -28px;
  height: 56px;
  z-index: -2;
  background: radial-gradient(ellipse at center, color-mix(in srgb, var(--ss-gold) 22%, transparent), transparent 70%);
  filter: blur(18px);
  pointer-events: none;
}
.bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 16px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--ss-hair);
  font: 400 0.7rem/1.4 var(--ss-font-mono);
  letter-spacing: 0.08em;
}
.cap {
  color: var(--ss-text-body);
  text-transform: uppercase;
}
.meta {
  color: var(--ss-text-body);
  opacity: 0.7;
}
.drawing {
  padding: 22px 18px 8px;
}
.steps {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 18px 14px;
}
.step {
  appearance: none;
  cursor: pointer;
  padding: 5px 10px;
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-chip);
  background: transparent;
  color: var(--ss-text-body);
  font: 400 0.68rem/1.3 var(--ss-font-mono);
  letter-spacing: 0.08em;
  transition: color 0.3s var(--ss-ease-out), border-color 0.3s var(--ss-ease-out);
}
.step.lit {
  color: var(--ss-gold);
  border-color: var(--ss-thread);
}
.step.current {
  border-color: var(--ss-gold);
}
.step:hover {
  color: var(--ss-gold-hover);
}
.step:focus-visible {
  outline: 2px solid var(--ss-gold);
  outline-offset: 2px;
}
.terminal {
  margin: 0 18px 18px;
  padding: 12px 14px;
  background: var(--ss-surface);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-control);
}
@media (max-width: 640px) {
  .step {
    min-height: 44px;
  }
}
@media (min-width: 900px) {
  .drawing {
    padding: 28px 26px 10px;
  }
  .steps {
    padding: 8px 26px 16px;
  }
  .terminal {
    margin: 0 26px 26px;
  }
  .bar {
    padding: 12px 26px;
  }
}
</style>
