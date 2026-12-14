/** Errors shared by every harness adapter. */

/** The harness isn't runnable here (missing, too old, or lacks a flag strongsuit needs). */
export class HarnessUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessUnavailableError";
  }
}

/** The adapter won't launch as asked (a login it can't use, a resume it can't do). Nothing was spawned. */
export class LaunchRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaunchRefusedError";
  }
}
