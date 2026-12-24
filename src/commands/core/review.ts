/**
 * `suit review <suit> [--update] [--yes] [--allow-young-deps] [--json]`
 * (plan Task 14): the full review with the CLI's prompts, then its outcome.
 *
 * It re-asks an unchanged item refused before (ruling R29): an explicit
 * review is how a mistaken no is undone. `suit run` never re-asks.
 * With `--json`, stdout holds only `{ state, revision, inactive, warnings }`
 * (or `{ state: "refused", refused }`); everything else goes to stderr.
 *
 * `--plan` decides nothing: it prints what a review would ask, as one JSON
 * document (`planReview`), with or without `--json`.
 */

import fs from "node:fs";
import path from "node:path";
import { defaultLegacyRoot } from "../../core/migrate.js";
import { discardStage } from "../../core/stage.js";
import { listSuitNames } from "../../core/suits.js";
import { planReview } from "../../core/review/plan-json.js";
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
  plan?: boolean;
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

/** A signal's exit code (128 + its number). */
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

/**
 * `suit review <suit> --plan`. Every outcome is one JSON document; a signal
 * discards whatever is staged and exits with its code, printing nothing.
 */
async function cmdReviewPlan(name: string | undefined, o: ReviewFlags): Promise<number> {
  const fail = (why: string): number => {
    out(JSON.stringify({ state: "error", message: why }));
    return EXIT.error;
  };
  if (name === undefined) return fail("name a suit: suit review <suit> --plan");
  // --yes approves, and the others change what resolves: a plan takes none of them.
  if (o.yes === true || o.update === true || o.allowYoungDeps === true) {
    return fail("--plan can't be combined with --yes, --update or --allow-young-deps");
  }
  const unknown = unknownSuit(name);
  if (unknown !== undefined) return fail(unknown);

  const dirs: string[] = [];
  const stop = (signal: keyof typeof SIGNAL_EXIT): void => {
    for (const dir of dirs) {
      try {
        discardStage({ dir });
      } catch {
        // Exit anyway, and still try the others.
      }
    }
    process.exit(SIGNAL_EXIT[signal]);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    out(JSON.stringify(await planReview(name, { onStage: (dir) => dirs.push(dir) })));
    return EXIT.ok;
  } catch (e) {
    return fail(message(e).split("\n").map(escapeText).join("\n"));
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

export async function cmdReview(name: string | undefined, o: ReviewFlags): Promise<number> {
  if (o.plan === true) return cmdReviewPlan(name, o);
  if (name === undefined) {
    err("name a suit: suit review <suit>");
    return EXIT.usage;
  }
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
