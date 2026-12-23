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
  // In turn: a failed one must not leave the other running under the next write.
  const library = await suit(["library"]);
  const list = await suit(["list"]);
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

export type StatusKind = "error" | "note";

/** What the status bar says. The first error holds until `clear`, called on the next user action. */
export class StatusLine {
  private failed = false;

  constructor(private readonly render: (kind: StatusKind | "", text: string) => void) {}

  show(kind: StatusKind, text: string): void {
    if (this.failed) return;
    this.failed = kind === "error";
    this.render(kind, text);
  }

  clear(): void {
    this.failed = false;
    this.render("", "");
  }
}

export interface Hooks {
  /** `grid()` may answer differently now. */
  changed(): void;
  status(kind: StatusKind, text: string): void;
  /** Resolves to the chosen donor, or `undefined` to leave things as they are. */
  chooseDonor(target: string, server: string, donors: string[]): Promise<string | undefined>;
  /** Asked before a remove that deletes the only definition of an mcp server. */
  confirmForget(target: string, server: string): Promise<boolean>;
  /** Whether a write is queued and not yet answered: quitting now would drop it. */
  unsaved(any: boolean): void;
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
  /** Suits with a rename or delete queued. */
  private busy: string[] = [];
  /** Writes queued and not yet answered. */
  private writing = 0;
  /** Set by `close`: no new write is taken. */
  private closing: { saved: Promise<boolean>; settle: (saved: boolean) => void; failed: boolean } | undefined;

  constructor(private readonly hooks: Hooks) {}

  grid(): Grid | undefined {
    if (this.base === undefined) return undefined;
    const shown = this.pending.reduce(apply, this.base);
    return { ...shown, columns: shown.columns.map((c) => (this.busy.includes(c.name) ? { ...c, busy: true } : c)) };
  }

  /** Reads again. Calls made while a read still waits its turn share it. */
  reload(): Promise<void> {
    this.waitingRead ??= this.queue.push(async () => {
      this.waitingRead = undefined;
      await this.read();
    });
    return this.waitingRead;
  }

  /**
   * Stops taking edits and resolves when every queued write is answered. `true`:
   * all were written, quit now. `false`: one failed, and edits are taken again.
   */
  close(): Promise<boolean> {
    if (this.closing === undefined) {
      let settle!: (saved: boolean) => void;
      const saved = new Promise<boolean>((done) => (settle = done));
      this.closing = { saved, settle, failed: false };
    }
    const { saved, settle } = this.closing;
    if (this.writing === 0) settle(true);
    return saved;
  }

  /** A click on a cell. Inherited cells and read-only suits are left alone. */
  async click(target: string, kind: Kind, name: string): Promise<void> {
    const cellRow = this.editable(target, kind, name);
    if (cellRow === undefined) return;
    let from: string | undefined;
    if (kind === "mcp" && cellRow.cells[target] === "none") {
      const offered = this.donorsFor(target, cellRow);
      if (offered.length === 0) {
        this.hooks.status("error", `No other suit defines the mcp server “${name}”, so there is nothing to copy it from.`);
        return;
      }
      from = offered.length > 1 ? await this.hooks.chooseDonor(target, name, offered) : offered[0];
      if (from === undefined) return;
    } else if (kind === "mcp" && this.onlyIn(target).includes(name)) {
      if (!(await this.hooks.confirmForget(target, name))) return;
    }
    // The grid may have changed while a dialog was open.
    const row = this.editable(target, kind, name);
    if (row === undefined || row.cells[target] !== cellRow.cells[target]) return;

    const args = toggle(target, row, from);
    const edit: Edit = { suit: target, kind, name, own: args[2] === "--add" };
    this.pending.push(edit);
    this.queued();
    this.hooks.changed();
    await this.queue.push(async () => {
      let ok = false;
      try {
        const done = (await suit(args)) as { notes?: string[] };
        ok = true;
        // Written: it stays shown even if the read below fails.
        if (this.base !== undefined) this.base = apply(this.base, edit);
        // While quitting, the status bar says that it is saving.
        if (done.notes?.length && !this.closing) this.hooks.status("note", done.notes.join(" · "));
      } catch (e) {
        this.hooks.status("error", messageOf(e));
      }
      this.written(ok);
      this.pending.splice(this.pending.indexOf(edit), 1);
      this.hooks.changed();
      await this.read();
    });
  }

  create(name: string): Promise<boolean> {
    return this.write(["new", name]);
  }

  /** To the same name is a cancel. */
  rename(from: string, to: string): Promise<boolean> {
    return from === to ? Promise.resolve(true) : this.write(["rename", from, to], from);
  }

  remove(name: string): Promise<boolean> {
    return this.write(["delete", name], name);
  }

  /** The row of a cell that may be written, else `undefined`. */
  private editable(target: string, kind: Kind, name: string): Row | undefined {
    if (this.closing) return undefined;
    const grid = this.grid();
    const column = grid?.columns.find((c) => c.name === target);
    if (column === undefined || column.readOnly || column.busy) return undefined;
    const row = grid!.groups.flatMap((g) => g.rows).find((r) => r.kind === kind && r.name === name);
    return row === undefined || row.cells[target] === "inherited" ? undefined : row;
  }

  private donorsFor(target: string, row: Row): string[] {
    return donors(target, row).filter((name) => !this.busy.includes(name));
  }

  /**
   * The mcp servers of `target` that no other suit is sure to keep: a copy still
   * waiting may fail, and a suit queued for rename or delete may not be there after it.
   */
  onlyIn(target: string): string[] {
    const shown = this.grid();
    if (shown === undefined) return [];
    const kept = this.pending.filter((edit) => !edit.own).reduce(apply, this.base!);
    const servers = (grid: Grid): Row[] => grid.groups.flatMap((g) => g.rows).filter((r) => r.kind === "mcp");
    return servers(shown)
      .filter((row) => row.cells[target] === "own")
      .filter((row) => {
        const written = servers(kept).find((r) => r.name === row.name);
        return written === undefined || this.donorsFor(target, written).length === 0;
      })
      .map((row) => row.name);
  }

  /** `holds` is a suit whose cells are left alone until this is over. */
  private async write(args: string[], holds?: string): Promise<boolean> {
    let ok = false;
    if (this.closing) return ok;
    this.queued();
    if (holds !== undefined) {
      this.busy.push(holds);
      this.hooks.changed();
    }
    await this.queue.push(async () => {
      try {
        await suit(args);
        ok = true;
      } catch (e) {
        this.hooks.status("error", messageOf(e));
      }
      this.written(ok);
      await this.read();
      if (holds !== undefined) {
        this.busy.splice(this.busy.indexOf(holds), 1);
        this.hooks.changed();
      }
    });
    return ok;
  }

  private queued(): void {
    if (this.writing++ === 0) this.hooks.unsaved(true);
  }

  private written(ok: boolean): void {
    if (!ok && this.closing) this.closing.failed = true;
    if (--this.writing > 0) return;
    this.hooks.unsaved(false);
    if (this.closing === undefined) return;
    const { settle, failed } = this.closing;
    // After a failure the app stays open: edits are taken and reads run again.
    if (failed) this.closing = undefined;
    settle(!failed);
  }

  private async read(): Promise<void> {
    // A quit does not wait for a read, and nothing would be left to show it.
    if (this.closing) return;
    try {
      this.base = await refresh();
    } catch (e) {
      this.hooks.status("error", messageOf(e));
    }
    this.hooks.changed();
  }
}
