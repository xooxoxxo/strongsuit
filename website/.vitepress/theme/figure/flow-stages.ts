// Per-stage Motion sequences for FigFlow. The end state of every stage is declarative
// (FigFlow derives it from the stage index); these sequences only animate INTO that state,
// so seeking never depends on what played before.
import type * as MotionNS from "motion";

type Controls = { stop(): void };

export interface StageCtx {
  root: HTMLElement;
  motion: typeof MotionNS;
  track(c: Controls): void;
  later(fn: () => void, ms: number): void;
  set: {
    revealed(n: number): void;
    approved(n: number): void;
    stamped(on: boolean): void;
    counts(progress: number): void;
  };
  rowCount: number;
}

const ease = [0.16, 1, 0.3, 1] as const;
const all = (root: HTMLElement, sel: string) => Array.from(root.querySelectorAll<HTMLElement>(sel));
const one = (root: HTMLElement, sel: string) => root.querySelector<HTMLElement>(sel);

function library({ root, motion, track }: StageCtx) {
  const chips = all(root, "[data-lib] [data-chip]");
  if (chips.length) track(motion.animate(chips, { opacity: [0, 1], y: [8, 0] }, { duration: 0.6, ease, delay: motion.stagger(0.07) }));
}

function create({ root, motion, track }: StageCtx) {
  // glow + lift the picked chips, then fly copies into the suit frame (FLIP: only transform animates)
  const picked = all(root, "[data-lib] [data-pick]");
  if (picked.length) track(motion.animate(picked, { scale: [1, 1.14, 1] }, { duration: 0.7, ease, delay: motion.stagger(0.12) }));
  all(root, "[data-frame] [data-fchip]").forEach((el, i) => {
    const src = one(root, `[data-lib] [data-key="${el.dataset.key}"]`);
    if (!src) return;
    const a = src.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    track(
      motion.animate(
        el,
        { x: [a.left - b.left, 0], y: [a.top - b.top, 0], opacity: [0, 1, 1], scale: [1.08, 1] },
        { duration: 1.0, ease, delay: 0.8 + i * 0.22 },
      ),
    );
  });
  const frame = one(root, "[data-frame]");
  if (frame) track(motion.animate(frame, { opacity: [0.4, 1] }, { duration: 0.8, ease, delay: 0.6 }));
}

function review({ root, motion, track, later, set, rowCount }: StageCtx) {
  const tag = one(root, "[data-tag]");
  if (tag) track(motion.animate(tag, { opacity: [0, 1], y: [12, 0] }, { duration: 0.6, ease }));
  // reveal a row, tick it; the last row (the MCP server, ORANGE) waits for the reviewer's "yes"
  const steps: [number, () => void][] = [];
  let t = 500;
  for (let n = 1; n <= rowCount; n++) {
    steps.push([t, () => set.revealed(n)]);
    const last = n === rowCount;
    t += last ? 800 : 330;
    steps.push([t, () => set.approved(n)]);
    t += 350;
  }
  steps.forEach(([ms, fn]) => later(fn, ms));
  later(() => {
    set.stamped(true);
    const stamp = one(root, "[data-stamp]");
    if (stamp) track(motion.animate(stamp, { scale: [1.2, 1], opacity: [0, 1] }, { duration: 0.35, ease }));
  }, t);
}

function wear({ root, motion, track, set }: StageCtx) {
  const stages = one(root, "[data-stages]");
  const from = one(root, "[data-panel='review']");
  const to = one(root, "[data-panel='wear']");
  const pulse = one(root, "[data-pulse]");
  if (stages && from && to && pulse) {
    const s = stages.getBoundingClientRect();
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    const horizontal = !!window.matchMedia("(min-width: 900px)").matches;
    const [p0, p1] = horizontal ? [a.left - s.left + a.width / 2, b.left - s.left + b.width / 2] : [a.top - s.top + 12, b.top - s.top + 12];
    track(
      motion.animate(
        pulse,
        horizontal ? { x: [p0, p1], opacity: [0, 1, 1, 0] } : { y: [p0, p1], opacity: [0, 1, 1, 0] },
        { duration: 1.2, ease: "easeInOut" },
      ),
    );
  }
  const session = one(root, "[data-session]");
  if (session) track(motion.animate(session, { opacity: [0.3, 1], y: [8, 0] }, { duration: 0.6, ease, delay: 0.9 }));
  track(motion.animate(0, 1, { duration: 0.9, delay: 1.2, ease: "easeOut", onUpdate: (v: number) => set.counts(v) }));
}

function harness({ root, motion, track }: StageCtx) {
  const marker = one(root, "[data-marker]");
  if (marker) track(motion.animate(marker, { x: ["-100%", "0%"] }, { duration: 0.8, ease, delay: 0.3 }));
  const body = one(root, "[data-harness-body]");
  if (body) track(motion.animate(body, { opacity: [0.2, 1], y: [6, 0] }, { duration: 0.7, ease, delay: 0.7 }));
}

const sequences = [library, create, review, wear, harness];
export function runStage(i: number, ctx: StageCtx): void {
  sequences[i]?.(ctx);
}
