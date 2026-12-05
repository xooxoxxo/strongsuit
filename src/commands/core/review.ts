/**
 * `suit review <suit> [--update] [--yes] [--allow-young-deps] [--json]`
 * (plan Task 14): the full review with the CLI's prompts, then its outcome.
 *
 * It re-asks an unchanged item refused before (ruling R29): an explicit
 * review is how a mistaken no is undone. `suit run` never re-asks.
 * With `--json`, stdout holds only `{ state, revision, inactive, warnings }`
 * (or `{ state: "refused", refused }`); everything else goes to stderr.
 */

import fs from "node:fs";
import path from "node:path";
import { defaultLegacyRoot } from "../../core/migrate.js";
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

/**
 * `no suit '<s>' (suits: a, b)`, or undefined when `name` is a suit. When the
 * legacy home has a suit of that name, the line says how to bring it over.
 */
export function unknownSuit(name: string): string | undefined {
  const names = listSuitNames();
  if (names.includes(name)) return undefined;
  const line = `no suit '${escapeText(name)}' (suits: ${names.length === 0 ? "none" : names.join(", ")})`;
  return isLegacySuit(name) ? `${line}; it is a legacy suit: run 'suit migrate', then 'suit review ${escapeText(name)}'` : line;
}

/** `<legacy root>/suits/<name>/suit.yaml` is a file (a plain name only: no separator, no `..`). */
function isLegacySuit(name: string): boolean {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes(path.sep)) return false;
  try {
    return fs.statSync(path.join(defaultLegacyRoot(), "suits", name, "suit.yaml")).isFile();
  } catch {
    return false;
  }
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
    err(escapeText(message(e)));
    return EXIT.error;
  }
}
