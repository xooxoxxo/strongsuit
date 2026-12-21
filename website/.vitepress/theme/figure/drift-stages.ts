// Per-stage Motion sequences for FigDrift. As in flow-stages.ts, the end state of every stage is
// declarative (FigDrift derives it from the stage index); these only animate INTO that state.
import type { PlayCtx } from "./useFigure";

export interface DriftCtx extends PlayCtx {
  set: { scramble(p: number | null): void };
}

const ease = [0.16, 1, 0.3, 1] as const;
const all = (root: HTMLElement, sel: string) => Array.from(root.querySelectorAll<HTMLElement>(sel));
const one = (root: HTMLElement, sel: string) => root.querySelector<HTMLElement>(sel);

function pinned({ root, motion, track }: DriftCtx) {
  const chips = all(root, "[data-sess] [data-chip]");
  if (chips.length) track(motion.animate(chips, { opacity: [0, 1], y: [8, 0] }, { duration: 0.6, ease, delay: motion.stagger(0.1) }));
  const stamp = one(root, "[data-stamp]");
  if (stamp) track(motion.animate(stamp, { opacity: [0, 1] }, { duration: 0.6, ease, delay: 0.5 }));
  const disk = one(root, "[data-disk]");
  if (disk) track(motion.animate(disk, { opacity: [0.4, 1], y: [8, 0] }, { duration: 0.6, ease, delay: 0.3 }));
}

function change({ root, motion, track, set }: DriftCtx) {
  // the definition's edited lines flicker in; the digest scrambles, then settles on the new one
  const lines = all(root, "[data-changed]");
  lines.forEach((el, i) => {
    // end on the line's CSS opacity (deleted lines are dimmed), so nothing snaps at the next stage
    const rest = Number(getComputedStyle(el).opacity) || 1;
    track(motion.animate(el, { opacity: [0, 1, 0.2, 1, 0.5, rest] }, { duration: 1.1, ease: "linear", delay: 0.2 + i * 0.12 }));
  });
  const chip = one(root, "[data-disk] [data-chip]");
  if (chip) track(motion.animate(chip, { x: [0, -3, 3, -2, 0] }, { duration: 0.4, delay: 0.2 }));
  track(motion.animate(0, 1, { duration: 1.0, delay: 0.3, ease: "linear", onUpdate: (v: number) => set.scramble(v >= 1 ? null : v) }));
  const mark = one(root, "[data-mismatch]");
  if (mark) track(motion.animate(mark, { opacity: [0, 1], x: [-6, 0] }, { duration: 0.5, ease, delay: 1.3 }));
}

function held({ root, motion, track }: DriftCtx) {
  const label = one(root, "[data-snap]");
  if (label) track(motion.animate(label, { opacity: [0, 1], y: [4, 0] }, { duration: 0.5, ease, delay: 1.0 }));
  const chip = one(root, "[data-sess] [data-arxiv]");
  if (chip) track(motion.animate(chip, { scale: [1, 1.1, 1] }, { duration: 0.7, ease, delay: 1.0 }));
  const wait = one(root, "[data-wait]");
  if (wait) track(motion.animate(wait, { opacity: [0, 1] }, { duration: 0.5, ease, delay: 0.6 }));
}

function review({ root, motion, track }: DriftCtx) {
  // the approved copy flies from where it waited into the session (only transform animates)
  const slot = one(root, "[data-slot]");
  const chip = one(root, "[data-sess] [data-arxiv]");
  if (slot && chip) {
    const a = slot.getBoundingClientRect();
    const b = chip.getBoundingClientRect();
    track(
      motion.animate(
        chip,
        { x: [a.left - b.left, 0], y: [a.top - b.top, 0], scale: [1.08, 1] },
        { duration: 1.1, ease, delay: 0.9 },
      ),
    );
  }
  const note = one(root, "[data-approved]");
  if (note) track(motion.animate(note, { opacity: [0, 1] }, { duration: 0.5, ease, delay: 0.5 }));
}

function rerun({ root, motion, track }: DriftCtx) {
  const stamp = one(root, "[data-stamp-new]");
  if (stamp) track(motion.animate(stamp, { scale: [1.2, 1], opacity: [0, 1] }, { duration: 0.4, ease, delay: 0.5 }));
  const chip = one(root, "[data-sess] [data-arxiv]");
  if (chip) track(motion.animate(chip, { scale: [1, 1.1, 1] }, { duration: 0.7, ease, delay: 0.5 }));
}

const sequences = [pinned, change, held, review, rerun];
export function runDriftStage(i: number, ctx: DriftCtx): void {
  sequences[i]?.(ctx);
}
