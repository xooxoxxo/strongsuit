/**
 * Review decisions (plan Task 15; D6 for local suits): which pending items
 * are approved automatically, which ask the owner, and which are refused.
 *
 * An item refused before (`refusedBefore`) or left out of what is published now
 * (`leftOutBefore`) is never approved on its own, whatever else applies to it:
 * the owner says yes, or it stays out.
 *
 * Principle 7: restrictions fail closed, conveniences fail open. Everything
 * printed from an item goes through `renderItem`/`escapeText`.
 *
 * In every suit, a `removed` item without `restriction` is approved
 * automatically (taking away something optional only narrows the suit) and
 * printed.
 *
 * A suit of local origin (D6) asks at most once:
 * - A `file` item (new or changed) is approved, `via: "local-origin"`, and
 *   printed as one line (`added skills:x`, `updated skills:x`).
 * - A `permissions` item that grants nothing the previous verified snapshot's
 *   permissions didn't (`narrowsOrEqual`) and newly holds no explicit `allow`
 *   or `full` (`newlyGrants`, ruling R24) is approved, `via: "restrict-only"`.
 *   A removed one, or one without a known previous value, is a widening.
 * - Everything else (MCP servers, hooks, native hooks, `x:`, `settings`,
 *   `manifest`, widening permissions, removed restrictions) goes into one
 *   batch: each item printed in full, then one heading and one `confirmBatch`.
 *   Yes approves all (`local-batch`), no refuses all (`refused`). With no TTY
 *   the batch is refused (`refused-noninteractive`). `--yes` never approves a
 *   local batch: what starts processes needs the one confirmation.
 *
 * A remote or unknown suit is decided one item at a time:
 * - A prompt is needed when the item is red, orange, `changed`, or a removed
 *   restriction. `yes` covers a `new` non-red item. So `--yes` never
 *   re-approves drifted content (the rule of legacy `sync.ts`/`up.ts`).
 * - With no TTY, a needed prompt refuses the item and says why. It never throws.
 *
 * Only an explicit no is a refusal the review pins (`via: "refused"`): a
 * batch or a prompt answered no. A refusal for want of a terminal
 * (`refused-noninteractive`) is never pinned, so the item stays pending.
 *
 * A `confirm` or `confirmBatch` that throws (Ctrl-C) rejects `decide`.
 */

import chalk from "chalk";
import { narrowsOrEqual, newlyGrants, parsePermissions, type Permissions } from "../manifest/permissions.js";
import { escapeText, renderItem, type ReviewItemV2 } from "./plan.js";

export type ItemState = "new" | "changed" | "removed";
export type Via = "prompt" | "yes" | "local-origin" | "restrict-only" | "local-batch" | "refused" | "refused-noninteractive";

export interface Pending {
  item: ReviewItemV2;
  state: ItemState;
  /** The detail approved before, for a `changed` item. */
  previousDetail?: string;
  /**
   * For a `permissions` item: the permissions of the previous verified
   * snapshot, `{}` when there was none. Absent when unknown (the snapshot
   * didn't load): then no permissions change counts as narrowing.
   */
  previousPermissions?: Permissions;
  /**
   * The owner said no to it before (a `refused` pin): the same bytes, which
   * `suit review` asks about again (ruling R29), or changed ones. `--yes`
   * never approves it.
   */
  refusedBefore?: boolean;
  /**
   * Approved earlier with these very bytes, but left out of what the lock
   * publishes now (`listLeftOut`): publishing it again takes a new yes.
   */
  leftOutBefore?: true;
  /**
   * New, and left out of what the lock publishes now (missing from the
   * library, say): a local suit doesn't take such a file on its own.
   */
  unseen?: true;
}

export interface DecisionV2 {
  item: ReviewItemV2;
  state: ItemState;
  approved: boolean;
  via: Via;
}

export interface DecideOptions {
  /** The suit's name, for the batch heading. */
  name: string;
  origin: "local" | "remote" | "unknown";
  yes?: boolean;
  /** Whether a human can answer. Defaults to whether stdin is a TTY. */
  interactive?: boolean;
  /** Asks the owner about one item. Defaults to a prompt that defaults to no. */
  confirm?: (p: Pending) => Promise<boolean>;
  /** Asks the owner about a local suit's batch, once. Defaults to a prompt that defaults to no. */
  confirmBatch?: (items: Pending[]) => Promise<boolean>;
  print?: (l: string) => void;
}

async function defaultConfirm(p: Pending): Promise<boolean> {
  const inquirer = (await import("inquirer")).default;
  const verb = p.state === "removed" ? "Approve removing" : p.state === "changed" ? "Approve the change to" : "Approve";
  const { approved } = await inquirer.prompt<{ approved: boolean }>([
    { type: "confirm", name: "approved", message: `${verb} ${escapeText(p.item.key)}?`, default: false },
  ]);
  return approved;
}

async function defaultConfirmBatch(items: Pending[]): Promise<boolean> {
  const inquirer = (await import("inquirer")).default;
  const { approved } = await inquirer.prompt<{ approved: boolean }>([
    { type: "confirm", name: "approved", message: items.length === 1 ? "Approve it?" : `Approve all ${items.length}?`, default: false },
  ]);
  return approved;
}

/** The item as the owner sees it before deciding: a diff when changed, a notice when removed, and what was said before. */
function render(p: Pending): string {
  const note = (l: string): string => `\n  ${chalk.yellow(l)}`;
  let out: string;
  if (p.state === "changed" && p.previousDetail !== undefined) out = renderItem({ ...p.item, detail: lineDiff(p.previousDetail, p.item.detail) });
  else {
    out = renderItem(p.item);
    if (p.state === "changed") out += note("(previous detail unknown)");
    if (p.state === "removed") out += note("will be removed");
  }
  if (p.refusedBefore === true) out += note("(you refused this before)");
  if (p.leftOutBefore === true) out += note("(left out of the suit now: approving puts it back)");
  if (p.unseen === true) out += note("(left out of the suit until now)");
  return out;
}

const REMOVING = "approved: removing an optional item";

/** Which convenience, if any, approves this item of a remote or unknown suit without a prompt. */
function autoVia(p: Pending, opts: DecideOptions): Via | undefined {
  const { item, state } = p;
  if (state === "removed") return item.restriction ? undefined : "yes";
  if (state !== "new" || p.refusedBefore === true || p.leftOutBefore === true) return undefined;
  if (opts.yes === true && item.risk !== "red") return "yes";
  return undefined;
}

/**
 * True when a live `permissions` item grants nothing its previous value
 * didn't, and holds no explicit `allow`/`full` the previous value didn't. The detail is the approved value as JSON; one that doesn't parse
 * back, or an unknown previous value, is not narrowing (fail closed).
 */
function narrows(p: Pending): boolean {
  if (p.previousPermissions === undefined) return false;
  try {
    const next = parsePermissions(JSON.parse(p.item.detail), "review");
    return narrowsOrEqual(p.previousPermissions, next) && !newlyGrants(p.previousPermissions, next);
  } catch {
    return false;
  }
}

/** Which rule approves this item of a local suit on its own; undefined puts it into the batch. */
function localVia(p: Pending): Via | undefined {
  const { item, state } = p;
  if (state === "removed") return item.restriction ? undefined : "yes";
  if (p.refusedBefore === true || p.leftOutBefore === true || p.unseen === true) return undefined;
  if (item.type === "file") return "local-origin";
  if (item.type === "permissions" && narrows(p)) return "restrict-only";
  return undefined;
}

/**
 * Whether `decide` approves `p` on its own, without a prompt or `--yes`: the
 * `content` class of `inspectSuit` and of a `contentOnly` review. For a local
 * suit, a file, permissions that only narrow, and the removal of an optional
 * item; for any other suit, only the removal of an optional item.
 */
export function isContent(p: Pending, origin: DecideOptions["origin"]): boolean {
  if (origin === "local") return localVia(p) !== undefined;
  return p.state === "removed" && !p.item.restriction;
}

async function decideLocal(pending: Pending[], opts: DecideOptions, print: (l: string) => void, interactive: boolean): Promise<DecisionV2[]> {
  const out: DecisionV2[] = [];
  const batch: number[] = [];
  pending.forEach((p, i) => {
    const via = localVia(p);
    if (via === undefined) {
      batch.push(i);
      return;
    }
    if (via === "local-origin") {
      print(`${p.state === "new" ? "added" : "updated"} ${escapeText(p.item.key)}`);
    } else {
      print(render(p));
      print(chalk.dim(`  ${via === "restrict-only" ? "approved: grants nothing the previous permissions didn't" : REMOVING}`));
    }
    out[i] = { item: p.item, state: p.state, approved: true, via };
  });
  if (batch.length === 0) return out;

  const items = batch.map((i) => pending[i]);
  for (const p of items) print(render(p));
  const suit = escapeText(opts.name);
  let approved = false;
  let via: Via;
  if (!interactive) {
    print(
      chalk.red(
        (items.length === 1
          ? `Refused 1 change to suit '${suit}': it starts processes or widens permissions, and there is no interactive terminal. ` +
            "--yes doesn't approve it. Run this again in an interactive terminal to review it."
          : `Refused ${items.length} changes to suit '${suit}': they start processes or widen permissions, and there is no interactive terminal. ` +
            "--yes doesn't approve them. Run this again in an interactive terminal to review them."),
      ),
    );
    via = "refused-noninteractive";
  } else {
    const why = items.some((p) => p.leftOutBefore === true || p.unseen === true) ? "start processes, widen permissions or put back what was left out" : "start processes or widen permissions";
    print(chalk.bold(`Approve these ${items.length} changes to suit '${suit}'? They ${why}.`));
    approved = (await (opts.confirmBatch ?? defaultConfirmBatch)(items)) === true;
    via = approved ? "local-batch" : "refused";
  }
  for (const i of batch) out[i] = { item: pending[i].item, state: pending[i].state, approved, via };
  return out;
}

export async function decide(pending: Pending[], opts: DecideOptions): Promise<DecisionV2[]> {
  const print = opts.print ?? ((l: string) => console.log(l));
  const interactive = opts.interactive ?? Boolean(process.stdin.isTTY);
  if (opts.origin === "local") return decideLocal(pending, opts, print, interactive);
  const confirm = opts.confirm ?? defaultConfirm;
  const out: DecisionV2[] = [];

  for (const p of pending) {
    print(render(p));
    const via = autoVia(p, opts);
    if (via !== undefined) {
      print(chalk.dim(`  ${p.state === "removed" ? REMOVING : "approved by --yes"}`));
      out.push({ item: p.item, state: p.state, approved: true, via });
      continue;
    }
    if (!interactive) {
      print(
        chalk.red(
          `  Refused ${escapeText(p.item.key)}: it needs your approval and there is no interactive terminal. ` +
            (p.state === "changed" ? "--yes never re-approves changed content. " : "") +
            "Run this again in an interactive terminal to review it.",
        ),
      );
      out.push({ item: p.item, state: p.state, approved: false, via: "refused-noninteractive" });
      continue;
    }
    const yes = (await confirm(p)) === true;
    out.push({ item: p.item, state: p.state, approved: yes, via: yes ? "prompt" : "refused" });
  }
  return out;
}

/** Above this many table cells, `lineDiff` stops looking for common lines. */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * A line diff over the longest common subsequence, keeping order and
 * duplicates. Each line is prefixed `  ` (kept), `- ` (only in `before`) or
 * `+ ` (only in `after`). On a tie a deletion is written before an insertion.
 *
 * Common leading and trailing lines are stripped first. If the rest would
 * need more than `MAX_DIFF_CELLS` table cells, every remaining `before` line
 * is printed as `- ` and every remaining `after` line as `+ `: still in full,
 * just without alignment, so a huge item can't stall or exhaust memory.
 */
export function lineDiff(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const lines: string[] = a.slice(0, start).map((l) => `  ${l}`);
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    for (const l of midA) lines.push(`- ${l}`);
    for (const l of midB) lines.push(`+ ${l}`);
  } else {
    lines.push(...lcsDiff(midA, midB));
  }
  for (const l of a.slice(endA)) lines.push(`  ${l}`);
  return lines.join("\n");
}

/** The LCS diff of two line lists, from a suffix table. */
function lcsDiff(a: string[], b: string[]): string[] {
  const w = b.length + 1;
  // lcs[i*w + j] = LCS length of a[i..] and b[j..].
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push(`  ${a[i++]}`);
      j++;
    } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
      lines.push(`- ${a[i++]}`);
    } else {
      lines.push(`+ ${b[j++]}`);
    }
  }
  while (i < a.length) lines.push(`- ${a[i++]}`);
  while (j < b.length) lines.push(`+ ${b[j++]}`);
  return lines;
}
