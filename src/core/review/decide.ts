/**
 * Review decisions (plan Task 15): which pending items are approved
 * automatically, which ask the owner, and which are refused.
 *
 * Principle 7: restrictions fail closed, conveniences fail open. There is no
 * bulk path. Each item is printed in full, then decided on its own:
 *
 * - A `removed` item without `restriction` is approved automatically (taking
 *   away something optional only narrows the suit) and printed.
 * - Otherwise a prompt is needed when the item is red, orange, `changed`, a
 *   removed restriction, or the suit is not of local origin. Two conveniences
 *   skip it: `yes` covers a `new` non-red item, and local origin covers a
 *   `new` yellow item. So `--yes` never re-approves drifted content (the rule
 *   of legacy `sync.ts`/`up.ts`).
 * - With no TTY, a needed prompt refuses the item and says why. It never throws.
 *
 * Everything printed from an item goes through `renderItem`/`escapeText`.
 */

import chalk from "chalk";
import { escapeText, renderItem, type ReviewItemV2 } from "./plan.js";

export type ItemState = "new" | "changed" | "removed";
export type Via = "prompt" | "yes" | "local-origin" | "refused-noninteractive";

export interface Pending {
  item: ReviewItemV2;
  state: ItemState;
  /** The detail approved before, for a `changed` item. */
  previousDetail?: string;
}

export interface DecisionV2 {
  item: ReviewItemV2;
  state: ItemState;
  approved: boolean;
  via: Via;
}

export interface DecideOptions {
  origin: "local" | "remote" | "unknown";
  yes?: boolean;
  /** Whether a human can answer. Defaults to whether stdin is a TTY. */
  interactive?: boolean;
  /** Asks the owner about one item. Defaults to a prompt that defaults to no. */
  confirm?: (p: Pending) => Promise<boolean>;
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

/** The item as the owner sees it before deciding: a diff when changed, a notice when removed. */
function render(p: Pending): string {
  if (p.state === "changed") {
    if (p.previousDetail === undefined) return `${renderItem(p.item)}\n  ${chalk.yellow("(previous detail unknown)")}`;
    return renderItem({ ...p.item, detail: lineDiff(p.previousDetail, p.item.detail) });
  }
  if (p.state === "removed") return `${renderItem(p.item)}\n  ${chalk.yellow("will be removed")}`;
  return renderItem(p.item);
}

/** Which convenience, if any, approves this item without a prompt. */
function autoVia(p: Pending, opts: DecideOptions): Via | undefined {
  const { item, state } = p;
  if (state === "removed") return item.restriction ? undefined : "yes";
  if (state !== "new") return undefined;
  if (opts.origin === "local" && item.risk === "yellow") return "local-origin";
  if (opts.yes === true && item.risk !== "red") return "yes";
  return undefined;
}

export async function decide(pending: Pending[], opts: DecideOptions): Promise<DecisionV2[]> {
  const print = opts.print ?? ((l: string) => console.log(l));
  const interactive = opts.interactive ?? Boolean(process.stdin.isTTY);
  const confirm = opts.confirm ?? defaultConfirm;
  const out: DecisionV2[] = [];

  for (const p of pending) {
    print(render(p));
    const via = autoVia(p, opts);
    if (via !== undefined) {
      const why = via === "local-origin" ? "approved: new instructions in a suit you created" : p.state === "removed" ? "approved: removing an optional item" : "approved by --yes";
      print(chalk.dim(`  ${why}`));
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
    out.push({ item: p.item, state: p.state, approved: (await confirm(p)) === true, via: "prompt" });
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
