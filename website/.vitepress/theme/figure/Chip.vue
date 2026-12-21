<script setup lang="ts">
defineProps<{ kind: string; name?: string; state: "dim" | "lit" | "picked" | "hidden" }>();
</script>

<template>
  <span class="chip" :class="`is-${state}`">
    <span class="kind">{{ kind }}</span>
    <span v-if="name" class="name">{{ name }}</span>
  </span>
</template>

<style scoped>
.chip {
  display: inline-block;
  max-width: 100%;
  padding: 3px 7px;
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-chip);
  background: var(--ss-surface);
  color: var(--ss-text-body);
  font: 400 0.72rem/1.3 var(--ss-font-mono);
  overflow-wrap: anywhere;
  transition: color 0.4s var(--ss-ease-out), border-color 0.4s var(--ss-ease-out),
    box-shadow 0.5s var(--ss-ease-out), opacity 0.4s var(--ss-ease-out), background-color 0.4s var(--ss-ease-out);
}
.kind {
  margin-right: 0.45em;
  font-size: 0.58rem;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.6;
}
.is-lit {
  color: var(--ss-text);
  border-color: var(--ss-thread);
}
.is-picked {
  color: var(--ss-gold);
  border-color: var(--ss-gold);
  background: var(--ss-panel-high);
  box-shadow: 0 0 12px color-mix(in srgb, var(--ss-gold) 35%, transparent);
}
.is-hidden {
  opacity: 0.28;
  border-style: dashed;
  color: var(--ss-text-body);
  text-decoration: line-through;
  text-decoration-color: var(--ss-hair);
}
</style>
