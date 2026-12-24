/** What the docked panel has open, and how wide it is. No DOM here. */

import { type Grid, type Kind } from "./grid";

export type Selection = { type: "item"; kind: Kind; name: string } | { type: "suit"; name: string };

export function sameSelection(a: Selection, b: Selection): boolean {
  if (a.type === "suit") return b.type === "suit" && a.name === b.name;
  return b.type === "item" && a.kind === b.kind && a.name === b.name;
}

/** The item names as the grid shows them, top to bottom. */
export function itemOrder(grid: Grid, closed: ReadonlySet<string>, small: boolean): Selection[] {
  return grid.groups
    .filter((group) => small || !closed.has(group.title))
    .flatMap((group) => group.rows.map((row): Selection => ({ type: "item", kind: row.kind, name: row.name })));
}

export const suitOrder = (grid: Grid): Selection[] => grid.columns.map((c): Selection => ({ type: "suit", name: c.name }));

/** What is before and after `at`: among what is `shown`, or among `all` when a filter has taken `at` out of view. */
export function neighbours(at: Selection, shown: Selection[], all: Selection[]): { previous: Selection | undefined; next: Selection | undefined } {
  const is = (other: Selection) => sameSelection(at, other);
  const order = shown.some(is) ? shown : all;
  const index = order.findIndex(is);
  return index < 0 ? { previous: undefined, next: undefined } : { previous: order[index - 1], next: order[index + 1] };
}

export class PanelState {
  selection: Selection | undefined;
  /** The full page instead of docked. */
  full = false;
  /** The tab picked; `undefined` is the first. */
  tab: string | undefined;
  /** Changes with every selection, so that a late answer can be told apart. */
  token = 0;
  private rename: { from: string; to: string } | undefined;

  /** `false` when it is open already. */
  open(selection: Selection): boolean {
    if (this.selection !== undefined && sameSelection(this.selection, selection)) return false;
    this.selection = selection;
    this.tab = undefined;
    this.token++;
    return true;
  }

  close(): void {
    this.selection = this.tab = undefined;
    this.full = false;
    this.token++;
  }

  showTab(tab: string): void {
    this.tab = tab;
  }

  /** One step back: from the full page to docked, where there is room, else closed. */
  escape(narrow: boolean): void {
    if (this.full && !narrow) this.full = false;
    else this.close();
  }

  wanted(token: number): boolean {
    return this.selection !== undefined && token === this.token;
  }

  /** A rename of a suit is queued: when its old name goes, what is open follows. */
  renaming(from: string, to: string): void {
    this.rename = { from, to };
  }

  /** The write is over, whether or not the new name has been seen. */
  renameDone(): void {
    this.rename = undefined;
  }

  /** After a read: follows a rename, and closes what is no longer there. */
  reconcile(grid: Grid): "same" | "followed" | "closed" {
    const at = this.selection;
    if (at === undefined) return "same";
    if (at.type === "item") {
      if (grid.groups.some((g) => g.rows.some((r) => r.kind === at.kind && r.name === at.name))) return "same";
    } else {
      const has = (name: string) => grid.columns.some((c) => c.name === name);
      if (has(at.name)) return "same";
      const rename = this.rename;
      if (rename?.from === at.name && has(rename.to)) {
        this.rename = undefined;
        // The same suit: the token stays, and so does what was typed.
        this.selection = { type: "suit", name: rename.to };
        return "followed";
      }
    }
    this.close();
    return "closed";
  }
}

export const DEFAULT_WIDTH = 396;
/** The width a small window starts with. */
const SMALL_WIDTH = 324;
const SMALL_WINDOW = 940;
export const MIN_WIDTH = 300;
const MAX_WIDTH = 610;
/** What the table and the divider keep for themselves. */
const TABLE_WIDTH = 406;

export const maxWidth = (viewport: number): number => Math.min(MAX_WIDTH, viewport - TABLE_WIDTH);

/** No room for table and panel side by side: the panel takes the whole window. */
export const isNarrow = (viewport: number): boolean => maxWidth(viewport) < MIN_WIDTH;

/** The docked width: what the owner set, or the default, within what fits. */
export function panelWidth(set: number | undefined, viewport: number): number {
  const wanted = set ?? (viewport < SMALL_WINDOW ? SMALL_WIDTH : DEFAULT_WIDTH);
  return Math.max(MIN_WIDTH, Math.min(maxWidth(viewport), wanted));
}

/** The remembered width, from storage. */
export function savedWidth(text: string | null): number | undefined {
  const width = text === null || text === "" ? NaN : Number(text);
  return Number.isFinite(width) ? width : undefined;
}
