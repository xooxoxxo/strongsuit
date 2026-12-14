/** Errors shared by every harness adapter. */

/** The harness isn't runnable here (missing, too old, or lacks a flag strongsuit needs). */
export class HarnessUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessUnavailableError";
  }
}
