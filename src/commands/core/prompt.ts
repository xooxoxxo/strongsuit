/**
 * The CLI's prompter seam (plan Task 14): every question the core commands
 * ask goes through one `Prompter`. `--no-input` makes `isTTY()` false.
 *
 * `decideCallbacks` adapts it to `DecideOptions.confirm` (one item of a
 * remote suit) and `confirmBatch` (a local suit's batch, once; preflight
 * P27). The batch heading itself is printed by `decide`.
 */

import type { DecideOptions, Pending } from "../../core/review/decide.js";
import { escapeText } from "../../core/review/plan.js";

export interface Prompter {
  isTTY(): boolean;
  confirm(message: string): Promise<boolean>;
}

/** inquirer on stderr (stdout stays the command's output), and whether stdin is a terminal. */
const inquirerPrompter: Prompter = {
  isTTY: () => Boolean(process.stdin.isTTY),
  async confirm(message) {
    const inquirer = (await import("inquirer")).default;
    const prompt = inquirer.createPromptModule({ output: process.stderr });
    const { ok } = await prompt<{ ok: boolean }>([{ type: "confirm", name: "ok", message, default: false }]);
    return ok;
  },
};

let current: Prompter | null = null;

/** Test seam: `null` restores the default (inquirer and `process.stdin.isTTY`). */
export function setPrompter(p: Prompter | null): void {
  current = p;
}

export function prompter(): Prompter {
  return current ?? inquirerPrompter;
}

/** Whether a human can answer here: a terminal, and no `--no-input`. */
export function interactive(noInput: boolean | undefined): boolean {
  return noInput !== true && prompter().isTTY();
}

/** The keys of `items`, escaped, for a question. */
const keys = (items: Pending[]): string => items.map((p) => escapeText(p.item.key)).join(", ");

/** `DecideOptions.confirm` and `confirmBatch` from the current prompter. */
export function decideCallbacks(): Required<Pick<DecideOptions, "confirm" | "confirmBatch">> {
  return {
    confirm: (p) => {
      const verb = p.state === "removed" ? "Approve removing" : p.state === "changed" ? "Approve the change to" : "Approve";
      return prompter().confirm(`${verb} ${escapeText(p.item.key)}?`);
    },
    confirmBatch: (items) =>
      prompter().confirm(items.length === 1 ? `Approve ${keys(items)}?` : `Approve all ${items.length} (${keys(items)})?`),
  };
}
