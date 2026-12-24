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
 * document (`planReview`), with or without `--json`. It shows env and header
 * values as a terminal review does.
 *
 * `--answer --json` reviews with an app's yes/no answers to such a plan, read
 * from stdin. Every outcome is one JSON document: today's fields plus
 * `approved`, or `refused` (the keys, and `reasons` for them), `changed` or
 * `error`, and prints no env or header value.
 */

import fs from "node:fs";
import path from "node:path";
import { LockConflictError } from "../../core/lock.js";
import { defaultLegacyRoot } from "../../core/migrate.js";
import { discardStage } from "../../core/stage.js";
import { listSuitNames } from "../../core/suits.js";
import { suitScrubber } from "../../core/review/answer-scrub.js";
import { planReview } from "../../core/review/plan-json.js";
import { escapeText } from "../../core/review/plan.js";
import { PlanChangedError, RejectedRestrictionError, reviewSuit, type ReviewSuitOptions } from "../../core/review/review-suit.js";
import { readAnswer } from "./answer-input.js";
import { err, EXIT, formatOutcome, message, out } from "./format.js";
import { decideCallbacks, interactive } from "./prompt.js";

export interface ReviewFlags {
  update?: boolean;
  yes?: boolean;
  allowYoungDeps?: boolean;
  noInput?: boolean;
  json?: boolean;
  plan?: boolean;
  answer?: boolean;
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
    // A signal that arrived during the synchronous work is handled now, not swallowed.
    // Node reads signals in the event loop's poll phase. One turn can end before the
    // next poll; an immediate queued by an immediate can't.
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

/**
 * `suit review <suit> --answer --json`. Nothing is asked here: the answers are
 * the whole of the owner's say, so a session wearing a suit can't send them.
 */
async function cmdReviewAnswer(name: string | undefined, o: ReviewFlags): Promise<number> {
  // No env or header value is printed: all that is written about the suit goes through this.
  let scrub = (s: string): string => s;
  const fail = (why: string, state: "error" | "changed" = "error"): number => {
    out(JSON.stringify({ state, message: scrub(why).split("\n").map(escapeText).join("\n") }));
    return EXIT.error;
  };
  if (o.plan === true) return fail("--answer can't be combined with --plan");
  // --yes approves, and the others change what resolves: the answers were given for none of them.
  if (o.yes === true || o.update === true || o.allowYoungDeps === true) {
    return fail("--answer can't be combined with --yes, --update or --allow-young-deps");
  }
  if (o.json !== true) return fail("--answer needs --json");
  if (name === undefined) return fail("name a suit: suit review <suit> --answer --json");
  // Before stdin is read or anything is staged. Set at all, even to nothing.
  if (process.env.STRONGSUIT_SESSION_ID !== undefined) {
    return fail("a session wearing a suit can't approve one; do it in the app or your own terminal");
  }
  try {
    const unknown = unknownSuit(name);
    if (unknown !== undefined) return fail(unknown);
    const answer = await readAnswer();
    // Only now: the suit may be edited while stdin is waited for.
    scrub = suitScrubber(name);
    const { state, revision, inactive, warnings, approved } = await reviewSuit(name, { answer });
    out(
      JSON.stringify({
        state,
        revision,
        inactive: inactive.map((i) => ({ key: i.key, reason: scrub(i.reason) })),
        warnings: warnings.map(scrub),
        approved,
      }),
    );
    return EXIT.ok;
  } catch (e) {
    if (e instanceof RejectedRestrictionError) {
      const reasons = e.refused.map((r) => ({ key: r.key, reason: escapeText(scrub(r.reason)) }));
      out(JSON.stringify({ state: "refused", refused: e.keys, reasons }));
      for (const l of formatOutcome(e)) err(scrub(l));
      return EXIT.refused;
    }
    // Either way the app has to plan again: another review may have committed first.
    return fail(message(e), e instanceof PlanChangedError || e instanceof LockConflictError ? "changed" : "error");
  }
}

export async function cmdReview(name: string | undefined, o: ReviewFlags): Promise<number> {
  if (o.answer === true) return cmdReviewAnswer(name, o);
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
