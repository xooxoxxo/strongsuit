/**
 * Exit codes and output of the core commands (plan Task 14).
 *
 * stdout carries a command's result (`suit review`'s outcome, its JSON);
 * stderr carries everything else, and all of `suit run`'s own lines, since
 * claude owns stdout once it runs (`-p` output included).
 */

import { escapeText } from "../../core/review/plan.js";
import { inactiveLines, RejectedRestrictionError, type ReviewOutcome } from "../../core/review/review-suit.js";

export const EXIT = { ok: 0, error: 1, usage: 2, needsReview: 3, blocked: 4, refused: 5 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const out = (l: string): void => {
  process.stdout.write(`${l}\n`);
};
export const err = (l: string): void => {
  process.stderr.write(`${l}\n`);
};

/** An error's message, for a line on stderr. */
export const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * A review's result as lines. Every key, reason and warning goes through
 * `escapeText` (a refusal's lines already did, in `inactiveLines`).
 */
export function formatOutcome(o: ReviewOutcome | RejectedRestrictionError): string[] {
  if (o instanceof RejectedRestrictionError) {
    return ["refused; the lock and the previous snapshot are unchanged:", ...o.lines.map((l) => `  ${l}`)];
  }
  const lines = [o.state === "updated" ? `reviewed: revision ${o.revision}` : `already current: revision ${o.revision}`];
  if (o.inactive.length > 0) lines.push("left out:", ...inactiveLines(o.inactive).map((l) => `  ${l}`));
  for (const w of o.warnings) lines.push(`warning: ${escapeText(w)}`);
  return lines;
}
