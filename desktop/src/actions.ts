/**
 * What a click does. Every read and write goes through one queue, so an answer
 * is never older than the one shown before it. What the grid shows is the last
 * answer with the edits still waiting applied on top. No DOM here.
 */

import { suit } from "./api";
import { buildGrid, type Grid, type Kind, type LibraryJson, type ListRow, type Row } from "./grid";

/** Runs ops one at a time, in the order they were pushed. */
export class EditQueue {
  private tail: Promise<void> = Promise.resolve();

  /** Resolves when `op` is over. An op reports its own errors; a throw does not stop the queue. */
  push(op: () => Promise<void>): Promise<void> {
    this.tail = this.tail.then(op).catch((e: unknown) => console.error(e));
    return this.tail;
  }
}

export async function refresh(): Promise<Grid> {
  const [library, list] = await Promise.all([suit(["library"]), suit(["list"])]);
  return buildGrid(library as LibraryJson, (list as { suits: ListRow[] }).suits);
}

/** The suits an mcp server can be copied from. */
export function donors(target: string, row: Row): string[] {
  return Object.keys(row.cells).filter((name) => name !== target && row.cells[name] === "own");
}

/** The `suit edit` args that flip this cell. `from` is the donor of an mcp add. */
export function toggle(target: string, row: Row, from = donors(target, row)[0]): string[] {
  const ref = `${row.kind}:${row.name}`;
  if (row.cells[target] === "own") return ["edit", target, "--remove", ref];
  const args = ["edit", target, "--add", ref];
  return row.kind === "mcp" && from !== undefined ? [...args, "--from", from] : args;
}

export interface Hooks {
  /** `grid()` may answer differently now. */
  changed(): void;
  status(kind: "error" | "note", text: string): void;
  /** Resolves to the chosen donor, or `undefined` to leave things as they are. */
  chooseDonor(target: string, server: string, donors: string[]): Promise<string | undefined>;
}

interface Edit {
  suit: string;
  kind: Kind;
  name: string;
  own: boolean;
}

/** `grid` with the cell an edit writes set to what it writes. */
function apply(grid: Grid, edit: Edit): Grid {
  return {
    columns: grid.columns,
    groups: grid.groups.map((group) => ({
      title: group.title,
      rows: group.rows.map((row) => {
        if (row.kind !== edit.kind || row.name !== edit.name || !(edit.suit in row.cells)) return row;
        const { [edit.suit]: _, ...inheritedFrom } = row.inheritedFrom;
        return { ...row, cells: { ...row.cells, [edit.suit]: edit.own ? ("own" as const) : ("none" as const) }, inheritedFrom };
      }),
    })),
  };
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Ledger {
  private readonly queue = new EditQueue();
  private base: Grid | undefined;
  private pending: Edit[] = [];
  private waitingRead: Promise<void> | undefined;

  constructor(private readonly hooks: Hooks) {}

  grid(): Grid | undefined {
    return this.base === undefined ? undefined : this.pending.reduce(apply, this.base);
  }

  /** Reads again. Calls made while a read still waits its turn share it. */
  reload(): Promise<void> {
    this.waitingRead ??= this.queue.push(async () => {
      this.waitingRead = undefined;
      await this.read();
    });
    return this.waitingRead;
  }

  /** A click on a cell. Inherited cells and read-only suits are left alone. */
  async click(target: string, kind: Kind, name: string): Promise<void> {
    const cellRow = this.editable(target, kind, name);
    if (cellRow === undefined) return;
    let from: string | undefined;
    if (kind === "mcp" && cellRow.cells[target] === "none") {
      const offered = donors(target, cellRow);
      from = offered.length > 1 ? await this.hooks.chooseDonor(target, name, offered) : offered[0];
      if (offered.length > 1 && from === undefined) return;
    }
    // The grid may have changed while a donor was being chosen.
    const row = this.editable(target, kind, name);
    if (row === undefined || row.cells[target] !== cellRow.cells[target]) return;

    const args = toggle(target, row, from);
    const edit: Edit = { suit: target, kind, name, own: args[2] === "--add" };
    this.pending.push(edit);
    this.hooks.changed();
    await this.queue.push(async () => {
      try {
        const done = (await suit(args)) as { notes?: string[] };
        // Written: it stays shown even if the read below fails.
        if (this.base !== undefined) this.base = apply(this.base, edit);
        if (done.notes?.length) this.hooks.status("note", done.notes.join(" · "));
      } catch (e) {
        this.hooks.status("error", messageOf(e));
      }
      this.pending.splice(this.pending.indexOf(edit), 1);
      this.hooks.changed();
      await this.read();
    });
  }

  create(name: string): Promise<boolean> {
    return this.write(["new", name]);
  }

  rename(from: string, to: string): Promise<boolean> {
    return this.write(["rename", from, to]);
  }

  remove(name: string): Promise<boolean> {
    return this.write(["delete", name]);
  }

  /** The row of a cell that may be written, else `undefined`. */
  private editable(target: string, kind: Kind, name: string): Row | undefined {
    const grid = this.grid();
    const column = grid?.columns.find((c) => c.name === target);
    if (column === undefined || column.readOnly) return undefined;
    const row = grid!.groups.flatMap((g) => g.rows).find((r) => r.kind === kind && r.name === name);
    return row === undefined || row.cells[target] === "inherited" ? undefined : row;
  }

  private async write(args: string[]): Promise<boolean> {
    let ok = false;
    await this.queue.push(async () => {
      try {
        await suit(args);
        ok = true;
      } catch (e) {
        this.hooks.status("error", messageOf(e));
      }
      await this.read();
    });
    return ok;
  }

  private async read(): Promise<void> {
    try {
      this.base = await refresh();
    } catch (e) {
      this.hooks.status("error", messageOf(e));
    }
    this.hooks.changed();
  }
}
