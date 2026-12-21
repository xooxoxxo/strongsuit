<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";

const props = defineProps<{ command: string }>();

const status = ref<"" | "copied" | "manual">("");
const text = ref<HTMLElement | null>(null);
let timer: ReturnType<typeof setTimeout> | null = null;

function flash(next: "copied" | "manual") {
  status.value = next;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => (status.value = ""), 1500);
}

function selectText() {
  const el = text.value;
  if (!el) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

async function copy() {
  try {
    if (!navigator.clipboard) throw new Error("no clipboard");
    await navigator.clipboard.writeText(props.command);
    flash("copied");
  } catch {
    selectText();
    flash("manual");
  }
}
onBeforeUnmount(() => timer && clearTimeout(timer));
</script>

<template>
  <div class="cmd">
    <span class="prompt" aria-hidden="true">$</span>
    <code ref="text" class="text">{{ command }}</code>
    <span class="status" aria-live="polite">{{ status === "copied" ? "copied" : status === "manual" ? "press ⌘C" : "" }}</span>
    <button class="copy" type="button" aria-label="Copy command" @click="copy">
      <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
        <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
        <path d="M10.5 5.5V3.5a1.5 1.5 0 0 0-1.5-1.5H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.cmd {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  max-width: 100%;
  padding: 6px 6px 6px 16px;
  background: var(--ss-panel);
  border: 1px solid var(--ss-hair);
  border-radius: var(--ss-radius-control);
  font-family: var(--ss-font-mono);
  transition: border-color 0.15s;
}
.cmd:hover {
  border-color: var(--ss-thread);
}
.prompt {
  color: var(--ss-text-body);
}
.text {
  color: var(--ss-text);
  font: 400 0.9rem/1.4 var(--ss-font-mono);
  background: none;
  padding: 0;
  overflow-x: auto;
  white-space: nowrap;
  user-select: all;
}
.status {
  min-width: 4.5em;
  font-size: 0.72rem;
  color: var(--ss-text);
  text-align: right;
}
.copy {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  flex: none;
  color: var(--ss-text-body);
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  transition: color 0.15s, background-color 0.15s;
}
/* Phones: the status takes no room of its own, so the whole command fits. It
   covers the end of the command for the moment it shows. */
@media (max-width: 640px) {
  .cmd {
    position: relative;
    gap: 8px;
    padding-left: 12px;
  }
  .status {
    position: absolute;
    right: 50px;
    min-width: 0;
    background: var(--ss-panel);
  }
  .status:not(:empty) {
    padding-left: 12px;
  }
  .copy {
    width: 44px;
    height: 44px;
  }
}
.copy:hover {
  color: var(--ss-text);
  background: var(--ss-panel-high);
}
.copy:focus-visible {
  outline: 2px solid var(--ss-gold);
  outline-offset: 2px;
}
</style>
