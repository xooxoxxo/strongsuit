<script setup lang="ts">
import type { ReviewRow } from "./transcripts";

const props = defineProps<{
  rows: ReviewRow[];
  /** rows shown so far */
  revealed: number;
  /** rows whose outcome is ticked; defaults to `revealed` */
  approvedCount?: number;
  digest?: string;
  stamped: boolean;
}>();

const outcomeText: Record<ReviewRow["outcome"], string> = {
  "approved-local": "approved · local",
  approved: "approved",
  refused: "refused",
};
const approved = (i: number) => i < (props.approvedCount ?? props.revealed);
</script>

<template>
  <div class="tag">
    <div class="head"><span>SPEC TAG</span><span>REVIEW</span></div>
    <ul class="rows">
      <li v-for="(r, i) in rows" :key="r.key" class="row" :class="{ shown: i < revealed }" data-row>
        <div class="line">
          <span class="key">{{ r.key }}</span>
          <span class="risk" :class="r.risk.toLowerCase()">{{ r.risk }}</span>
        </div>
        <div class="why">{{ r.reason }}</div>
        <div class="line">
          <span class="out" :class="{ on: approved(i) }" data-tick>
            <template v-if="approved(i)">✓ {{ outcomeText[r.outcome] }}</template>
            <template v-else>…</template>
          </span>
        </div>
      </li>
    </ul>
    <div v-if="digest" class="foot">
      <span class="pin">pinned sha-256 {{ digest }}</span>
      <span class="stamp" :class="{ on: stamped }" data-stamp data-anim aria-hidden="true">PINNED</span>
    </div>
  </div>
</template>

<style scoped>
.tag {
  background: var(--ss-paper);
  color: var(--ss-ink);
  border-radius: var(--ss-radius-chip);
  padding: 10px 12px 12px;
  line-height: 1.4;
  font-family: var(--ss-font-mono);
  position: relative;
}
.head {
  display: flex;
  justify-content: space-between;
  font-size: 0.62rem;
  letter-spacing: 0.1em;
  padding-bottom: 6px;
  border-bottom: 1px solid color-mix(in srgb, var(--ss-ink) 22%, transparent);
}
.rows {
  list-style: none;
  margin: 0;
  padding: 0;
}
.row {
  padding: 7px 0;
  border-bottom: 1px dashed color-mix(in srgb, var(--ss-ink) 20%, transparent);
  transition: opacity 0.45s var(--ss-ease-out);
  opacity: 0.18;
}
.row.shown {
  opacity: 1;
}
.line {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: baseline;
}
.key {
  font-size: 0.74rem;
  font-weight: 700;
  overflow-wrap: anywhere;
}
.risk {
  font-size: 0.56rem;
  letter-spacing: 0.1em;
  padding: 1px 5px;
  border: 1px solid currentColor;
  border-radius: 2px;
  flex: none;
}
.risk.orange {
  color: var(--ss-gold-deep);
}
.risk.red {
  color: var(--ss-error-paper);
}
.risk.yellow {
  color: color-mix(in srgb, var(--ss-ink) 70%, transparent);
}
.why {
  margin: 2px 0 3px;
  font-size: 0.62rem;
  opacity: 0.75;
  overflow-wrap: anywhere;
}
.out {
  font-size: 0.62rem;
  flex: none;
  opacity: 0.5;
}
.out.on {
  color: var(--ss-gold-deep);
  font-weight: 700;
  opacity: 1;
}
.foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-top: 9px;
  font-size: 0.62rem;
}
.pin {
  overflow-wrap: anywhere;
}
.stamp {
  flex: none;
  border: 2px solid var(--ss-gold-deep);
  color: var(--ss-gold-deep);
  border-radius: var(--ss-radius-chip);
  padding: 1px 6px;
  font-size: 0.6rem;
  font-weight: 700;
  letter-spacing: 0.14em;
  rotate: -6deg; /* individual property: composes with Motion's scale transform */
  opacity: 0;
}
.stamp.on {
  opacity: 1;
}
</style>
