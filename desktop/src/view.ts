/** Choices about how the grid is shown. No DOM here. */

import { type Column, type Grid, type ListRow } from "./grid";

/** A library of this many items or fewer gets tall rows with the kind under each name: what fits at 1200 x 780. */
export const SMALL_LIMIT = 7;

export const countItems = (g: Grid): number => g.groups.reduce((sum, group) => sum + group.rows.length, 0);

export const isSmall = (total: number): boolean => total > 0 && total <= SMALL_LIMIT;

/** Rows by name inside each group. `undefined` keeps the order the CLI gave. */
export function rowsByName(g: Grid, descending: boolean | undefined): Grid {
  if (descending === undefined) return g;
  const sign = descending ? -1 : 1;
  return {
    columns: g.columns,
    groups: g.groups.map((group) => ({
      title: group.title,
      rows: [...group.rows].sort((a, b) => sign * a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    })),
  };
}

export const STATE_WORDS: Record<ListRow["state"], string> = {
  current: "current",
  unreviewed: "not reviewed",
  drifted: "changed since review",
  unavailable: "could not load",
};

export interface Notice {
  label: string;
  suits: { name: string; why: string }[];
}

/** The one line at the top about suits that are not current. */
export function reviewNotice(columns: Column[]): Notice | undefined {
  const pending = columns.filter((c) => c.state !== "current");
  const [first] = pending;
  if (first === undefined) return undefined;
  const label =
    pending.length > 1
      ? `${pending.length} suits need attention`
      : `${first.name} ${first.state === "unavailable" ? "could not load" : "needs review"}`;
  return { label, suits: pending.map((c) => ({ name: c.name, why: STATE_WORDS[c.state] })) };
}

/** The key's words for the bent arrow. */
export function inheritedLabel(g: Grid): string {
  const from = new Set(g.groups.flatMap((group) => group.rows.flatMap((row) => Object.values(row.inheritedFrom))));
  const [only] = from;
  return from.size === 1 ? `From ${only}` : "Inherited";
}

export interface Position {
  row: number;
  col: number;
}

const STEPS: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

/** Where an arrow key goes from `at`. `undefined` for other keys. */
export function move(at: Position, key: string, size: { rows: number; cols: number }): Position | undefined {
  const step = STEPS[key];
  if (step === undefined) return undefined;
  const clamp = (n: number, length: number) => Math.min(Math.max(n, 0), length - 1);
  return { row: clamp(at.row + step[0], size.rows), col: clamp(at.col + step[1], size.cols) };
}

type Size = { width: number; height: number };

/** Where a tooltip goes: under its owner, else above it, else as low as still shows its start. */
export function placeTip(owner: { left: number; top: number; bottom: number }, tip: Size, view: Size): { left: number; top: number } {
  const edge = 8;
  const gap = 4;
  const left = Math.max(edge, Math.min(owner.left, view.width - tip.width - edge));
  const below = owner.bottom + gap;
  const above = owner.top - tip.height - gap;
  const fitsBelow = below + tip.height <= view.height - edge;
  const top = fitsBelow ? below : above >= edge ? above : Math.max(edge, view.height - tip.height - edge);
  return { left, top };
}
