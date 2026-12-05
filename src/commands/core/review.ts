/**
 * `suit review <suit> [--update] [--yes] [--allow-young-deps] [--json]`
 * (plan Task 14): the full review with the CLI's prompts, then its outcome.
 *
 * It re-asks an unchanged item refused before (ruling R29): an explicit
 * review is how a mistaken no is undone. `suit run` never re-asks.
 * With `--json`, stdout holds only `{ state, revision, inactive, warnings }`
 * (or `{ state: "refused", refused }`); everything else goes to stderr.
 */

import { listSuitNames } from "../../core/suits.js";
import { escapeText } from "../../core/review/plan.js";
import { RejectedRestrictionError, reviewSuit, type ReviewSuitOptions } from "../../core/review/review-suit.js";
import { err, EXIT, formatOutcome, message, out } from "./format.js";
import { decideCallbacks, interactive } from "./prompt.js";

export interface ReviewFlags {
  update?: boolean;
  yes?: boolean;
  allowYoungDeps?: boolean;
  noInput?: boolean;
  json?: boolean;
}

/** `no suit '<s>' (suits: a, b)`, or undefined when `name` is a suit. */
export function unknownSuit(name: string): string | undefined {
  const names = listSuitNames();
  if (names.includes(name)) return undefined;
  return `no suit '${escapeText(name)}' (suits: ${names.length === 0 ? "none" : names.join(", ")})`;
}

export async function cmdReview(name: string, o: ReviewFlags): Promise<number> {
  const unknown = unknownSuit(name);
  if (unknown !== undefined) {
    err(unknown);
    return EXIT.usage;
  }
  const opts: ReviewSuitOptions = {
    interactive: interactive(o.noInput),
    ...decideCallbacks(),
    print: o.json === true ? err : out,
    reconsiderRefused: true,
  };
  if (o.yes !== undefined) opts.yes = o.yes;
  if (o.update !== undefined) opts.update = o.update;
  if (o.allowYoungDeps !== undefined) opts.allowYoungDeps = o.allowYoungDeps;

  try {
    const outcome = await reviewSuit(name, opts);
    if (o.json === true) {
      const { state, revision, inactive, warnings } = outcome;
      out(JSON.stringify({ state, revision, inactive, warnings }));
    } else {
      for (const l of formatOutcome(outcome)) out(l);
    }
    return EXIT.ok;
  } catch (e) {
    if (e instanceof RejectedRestrictionError) {
      if (o.json === true) out(JSON.stringify({ state: "refused", refused: e.keys }));
      for (const l of formatOutcome(e)) err(l);
      return EXIT.refused;
    }
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    err(message(e));
    return EXIT.error;
  }
}
