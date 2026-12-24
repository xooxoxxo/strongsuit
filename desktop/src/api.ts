import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Run an allowlisted `suit` command and get its JSON document. `input` goes to
 * its stdin: needed by `note`, `describe` and `review --answer`, refused else.
 * A review's `changed` and `refused` documents resolve; `error` rejects.
 */
export function suit(args: string[], input?: string): Promise<unknown> {
  return invoke("suit", { args, input });
}

export interface JobProgress {
  id: number;
  read: number;
  total: number;
}

/** How a job ended: `value`, or why there is none (`"cancelled"` after a cancel). */
export interface JobDone {
  id: number;
  value?: unknown;
  error?: string;
}

/**
 * One job event for all jobs. An event can arrive before `startJob` has told
 * the caller the id, so the latest one nobody asked for yet is kept.
 */
function jobEvent<T extends { id: number }>(name: string) {
  const handlers = new Map<number, (event: T) => void>();
  const missed = new Map<number, T>();
  let listening: Promise<unknown> | undefined;
  return {
    listen: () =>
      (listening ??= listen<T>(name, ({ payload }) => {
        const run = handlers.get(payload.id);
        if (run) run(payload);
        else missed.set(payload.id, payload);
      }).catch((e: unknown) => {
        // A failure is not kept: the next job listens again.
        listening = undefined;
        throw e;
      })),
    on(id: number, run: (event: T) => void): void {
      handlers.set(id, run);
      const event = missed.get(id);
      missed.delete(id);
      if (event) run(event);
    },
    forget(id: number): void {
      handlers.delete(id);
      missed.delete(id);
    },
  };
}

const progress = jobEvent<JobProgress>("job-progress");
const done = jobEvent<JobDone>("job-done");
const ended = new Set<number>();

/** Start `review <suit> --plan` or `usage --refresh` and get the job's id. */
export async function startJob(args: string[]): Promise<number> {
  await Promise.all([progress.listen(), done.listen()]);
  return invoke("start_job", { args });
}

/** Call before `onJobDone`: a job that has ended reports no more progress. */
export function onJobProgress(id: number, run: (event: JobProgress) => void): void {
  if (!ended.has(id)) progress.on(id, run);
}

/** Runs once, also if the job has ended already. */
export function onJobDone(id: number, run: (event: JobDone) => void): void {
  done.on(id, (event) => {
    ended.add(id);
    progress.forget(id);
    done.forget(id);
    run(event);
  });
}

/** The job still ends with its `onJobDone`. */
export function cancelJob(id: number): Promise<void> {
  return invoke("cancel_job", { id });
}

/** Open an `http` or `https` link in the browser. */
export function openLink(url: string): Promise<void> {
  return invoke("open_link", { url });
}

/** While this is true, a close or quit is held and passed to `onQuit`. */
export function setUnsaved(unsaved: boolean): Promise<void> {
  return invoke("set_unsaved", { unsaved });
}

/** A held close or quit. */
export async function onQuit(run: () => void): Promise<void> {
  await listen("quit-requested", run);
}

export function quit(): Promise<void> {
  return invoke("quit");
}
