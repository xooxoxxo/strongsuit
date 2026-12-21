export interface StageSpec {
  id: string;
  label: string;
  durationMs: number;
}
export type PauseReason = "hover" | "focus" | "offscreen" | "hidden";
export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  now(): number;
}
export interface StageController {
  readonly stages: readonly StageSpec[];
  current(): number;
  start(): void;
  pause(r: PauseReason): void;
  resume(r: PauseReason): void;
  seek(index: number): void;
  onStage(cb: (index: number) => void): () => void;
  dispose(): void;
}

const defaultClock: Clock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => performance.now(),
};

export function createStageController(
  stages: readonly StageSpec[],
  opts: { clock?: Clock; holdMs?: number } = {},
): StageController {
  const clock = opts.clock ?? defaultClock;
  const holdMs = opts.holdMs ?? 1500;
  const listeners = new Set<(i: number) => void>();
  const reasons = new Set<PauseReason>();
  let index = 0;
  let started = false;
  let disposed = false;
  let handle: unknown = null;
  let dueAt = 0;
  let remaining = 0;

  const fullDuration = (i: number) => stages[i].durationMs + (i === stages.length - 1 ? holdMs : 0);

  const emit = () => listeners.forEach((cb) => cb(index));

  const cancel = () => {
    if (handle !== null) {
      clock.clearTimeout(handle);
      handle = null;
    }
  };

  const schedule = (ms: number) => {
    cancel();
    dueAt = clock.now() + ms;
    handle = clock.setTimeout(() => {
      handle = null;
      index = (index + 1) % stages.length;
      emit();
      remaining = fullDuration(index);
      if (reasons.size === 0) schedule(remaining);
    }, ms);
  };

  const enter = (i: number) => {
    index = i;
    emit();
    remaining = fullDuration(i);
    if (reasons.size === 0) schedule(remaining);
    else cancel();
  };

  return {
    stages,
    current: () => index,
    start() {
      if (disposed || started) return;
      started = true;
      enter(0);
    },
    pause(r) {
      if (disposed) return;
      const wasRunning = reasons.size === 0;
      reasons.add(r);
      if (wasRunning && handle !== null) {
        remaining = Math.max(0, dueAt - clock.now());
        cancel();
      }
    },
    resume(r) {
      if (disposed) return;
      reasons.delete(r);
      if (started && reasons.size === 0 && handle === null) schedule(remaining);
    },
    seek(i) {
      if (disposed) return;
      enter(Math.min(stages.length - 1, Math.max(0, Math.trunc(i))));
    },
    onStage(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    dispose() {
      disposed = true;
      cancel();
      listeners.clear();
    },
  };
}

export function shouldAnimate(env: { matchMedia?: (q: string) => { matches: boolean } }): boolean {
  if (!env.matchMedia) return false;
  return !env.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
