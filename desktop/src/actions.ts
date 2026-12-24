/**
 * What a click does. Every read and write goes through one queue, so an answer
 * is never older than the one shown before it. What the grid shows is the last
 * answer with the edits still waiting applied on top. No DOM here.
 */

import { suit } from "./api";
import { buildGrid, type Grid, type Kind, type LibraryJson, type ListRow, type McpServer, type Row } from "./grid";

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

/** Where an mcp add takes the settings: a library entry, or a suit's own. */
export interface Source {
  flag: "--copy" | "--from";
  name: string;
}

/** The `suit edit` args that flip this cell. Without a source an mcp add takes the library's copy. */
export function toggle(target: string, row: Row, source?: Source): string[] {
  const ref = `${row.kind}:${row.name}`;
  if (row.cells[target] === "own") return ["edit", target, "--remove", ref];
  return ["edit", target, "--add", ref, ...(source === undefined ? [] : [source.flag, source.name])];
}

/**
 * Whether the library entry `copy` is one of `server` as `target` had it:
 * `<server>-from-<target>`, maybe numbered. By name, as `suit edit` does: the
 * list may give a numbered one to a suit of that longer name.
 */
function keptFrom(copy: string, server: string, target: string): boolean {
  const rest = copy.slice(`${server}-from-`.length);
  return rest === target || (rest.startsWith(`${target}-`) && /^([2-9]|[1-9]\d+)$/.test(rest.slice(target.length + 1)));
}

/**
 * The settings a tick can give `target`, its own former ones first. None with a
 * library copy: there is nothing to choose.
 */
function sources(target: string, name: string, server: McpServer | undefined, from: string[]): Source[] {
  const former: Source[] = (server?.copies ?? []).filter((c) => keptFrom(c.name, name, target)).map((c) => ({ flag: "--copy", name: c.name }));
  if (!server?.inLibrary) return [...former, ...from.map((donor): Source => ({ flag: "--from", name: donor }))];
  return former.length === 0 ? [] : [...former, { flag: "--copy", name }];
}

/** What a write's answer has to say: its notes, and servers kept under another name. */
function said(answer: unknown): string {
  const { notes = [], kept = [] } = answer as { notes?: string[]; kept?: { server: string; as: string }[] };
  const renamed = kept.filter((k) => k.as !== k.server).map((k) => `“${k.server}” was kept in the library as “${k.as}”`);
  return [...renamed, ...notes].join(" · ");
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
  /** Asked when the suit had other settings before. `undefined` leaves things as they are. */
  chooseSettings(target: string, server: string, choices: Source[]): Promise<Source | undefined>;
  /** Whether a write is queued and not yet answered: quitting now would drop it. */
  unsaved(any: boolean): void;
}

/**
 * Text typed into the panel and not yet written, by the `suit` command that
 * writes it (`["note", "skills:x"]`, `["describe", suit]`); the text goes to its
 * stdin. A draft holds a quit from the first keystroke until it is written.
 */
export interface Drafts {
  /** The unwritten text, or `undefined` when there is none. */
  draft(args: string[]): string | undefined;
  /** The last write of it failed, and nothing was typed or written since. */
  failed(args: string[]): boolean;
  type(args: string[], text: string): void;
  /** Writes it through the queue. `false`: it failed, and the text is kept. */
  save(args: string[]): Promise<boolean>;
  /** Forgets it: what it is about is gone. */
  discard(args: string[]): void;
}

/** An mcp add whose settings are not decided yet. */
interface Deciding {
  suit: string;
  name: string;
}

/** Where a tick takes its settings from (`source` unset: the library), or how to ask. */
type Decision = { source?: Source } | { ask: () => Promise<Source | undefined> };

interface Draft {
  args: string[];
  text: string;
  failed?: boolean;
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

/** `grid` with the cell of an mcp server marked as being decided. */
function mark(grid: Grid, target: string, server: string): Grid {
  return {
    columns: grid.columns,
    groups: grid.groups.map((group) => ({
      title: group.title,
      rows: group.rows.map((row) => (row.kind === "mcp" && row.name === server ? { ...row, pending: [...(row.pending ?? []), target] } : row)),
    })),
  };
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Ledger implements Drafts {
  private readonly queue = new EditQueue();
  private base: Grid | undefined;
  private pending: Edit[] = [];
  private readonly deciding = new Set<Deciding>();
  private waitingRead: Promise<void> | undefined;
  /** Suits with a rename or delete queued. */
  private busy: string[] = [];
  /** Writes queued and not yet answered. */
  private writing = 0;
  private readonly drafts = new Map<string, Draft>();
  /** Draft writes queued and not yet answered. */
  private sending = 0;
  /** What `hooks.unsaved` was last told. */
  private dirty = false;
  /** The last read of the library failed, so `base` may be out of date. */
  private stale = false;
  /**
   * Suits renamed (to the new name) or deleted (`null`) by a write that no read
   * has shown yet: until one does, the grid and the panel say the old name.
   */
  private readonly moved = new Map<string, string | null>();
  /** Items deleted from the library that no read has shown yet. */
  private readonly removed = new Set<string>();
  /** Set by `close`: no new write is taken. */
  private closing: { saved: Promise<boolean>; settle: (saved: boolean) => void; failed: boolean } | undefined;

  constructor(private readonly hooks: Hooks) {}

  grid(): Grid | undefined {
    if (this.base === undefined) return undefined;
    let shown = this.pending.reduce(apply, this.base);
    for (const { suit: target, name } of this.deciding) shown = mark(shown, target, name);
    return { ...shown, columns: shown.columns.map((c) => (this.busy.includes(c.name) ? { ...c, busy: true } : c)) };
  }

  /** A suit's state in the library; `undefined` when the last read failed. */
  stateOf(suitName: string): ListRow["state"] | undefined {
    return this.stale ? undefined : this.base?.columns.find((c) => c.name === suitName)?.state;
  }

  /** Reads again. Calls made while a read still waits its turn share it. */
  reload(): Promise<void> {
    this.waitingRead ??= this.queue.push(async () => {
      this.waitingRead = undefined;
      await this.readGrid();
    });
    return this.waitingRead;
  }

  /** A read in turn with the writes, so that its answer is not older than one. */
  read(args: string[]): Promise<unknown> {
    return new Promise((resolve, reject) => void this.queue.push(() => suit(args).then(resolve, reject)));
  }

  /** Resolves once the writes queued before it are answered. */
  idle(): Promise<void> {
    return this.queue.push(async () => {});
  }

  /**
   * `suit review <suit> --answer`, as a write: a quit waits for it, and the
   * library is read again after. A `changed` or `refused` document resolves,
   * but keeps an app that was quitting open, so that it is seen.
   */
  answerReview(suitName: string, input: string): Promise<unknown> {
    if (this.closing) return Promise.reject(new Error("Strongsuit is quitting, so nothing was sent."));
    this.queued();
    return new Promise((resolve, reject) => {
      void this.queue.push(async () => {
        let done: (() => void) | undefined;
        let ok = false;
        try {
          const answer = await suit(["review", suitName, "--answer"], input);
          const { state } = answer as { state?: string };
          ok = state === "updated" || state === "current";
          if (!ok && this.closing) this.hooks.status("error", "The review did not go through, so Strongsuit stayed open.");
          done = () => resolve(answer);
        } catch (e) {
          if (this.closing) this.hooks.status("error", messageOf(e));
          done = () => reject(e);
        }
        this.written(ok);
        await this.readGrid();
        done();
      });
    });
  }

  /**
   * Stops taking edits, writes the drafts and resolves when every write is
   * answered; typing is still taken, and written too. `true`: all were written,
   * quit now. `false`: one failed, and edits are taken again.
   */
  close(): Promise<boolean> {
    if (this.closing === undefined) {
      let settle!: (saved: boolean) => void;
      const saved = new Promise<boolean>((done) => (settle = done));
      this.closing = { saved, settle, failed: false };
    }
    const { saved } = this.closing;
    this.saveDrafts();
    this.advance();
    return saved;
  }

  /** The new name of a suit whose rename no read has shown yet. */
  renamedTo(suitName: string): string | undefined {
    let name = suitName;
    for (let next = this.moved.get(name); next != null; next = this.moved.get(name)) name = next;
    return name === suitName ? undefined : name;
  }

  draft(args: string[]): string | undefined {
    const key = this.keyOf(args);
    return key === undefined ? undefined : this.drafts.get(key)?.text;
  }

  failed(args: string[]): boolean {
    const key = this.keyOf(args);
    return key !== undefined && this.drafts.get(key)?.failed === true;
  }

  type(args: string[], text: string): void {
    const key = this.keyOf(args);
    // What it is about is deleted: it could never be written.
    if (key === undefined) return;
    const draft = this.drafts.get(key);
    if (draft !== undefined) {
      if (draft.text !== text) draft.failed = false;
      draft.text = text;
    } else {
      this.drafts.set(key, { args: JSON.parse(key) as string[], text });
      this.report();
    }
  }

  save(args: string[]): Promise<boolean> {
    const key = this.keyOf(args);
    const draft = key === undefined ? undefined : this.drafts.get(key);
    return draft === undefined ? Promise.resolve(true) : this.send(draft);
  }

  discard(args: string[]): void {
    const key = this.keyOf(args);
    if (key !== undefined && this.drafts.delete(key)) this.advance();
  }

  /** A click on a cell. Inherited cells and read-only suits are left alone. */
  async click(target: string, kind: Kind, name: string): Promise<void> {
    const row = this.editable(target, kind, name);
    if (row === undefined) return;
    if (kind === "mcp" && row.cells[target] === "none") return this.addServer(target, name);
    await this.flip(target, kind, name, toggle(target, row));
  }

  /**
   * Ticks an mcp server once it is known which settings it gets. Until then the
   * click counts as unsaved, so that a quit waits for it; not while a dialog is
   * open, and a quit drops a click that needs one.
   */
  private async addServer(target: string, name: string): Promise<void> {
    // A second click while the first is being decided would ask twice.
    if ([...this.deciding].some((d) => d.suit === target && d.name === name)) return;
    const deciding: Deciding = { suit: target, name };
    this.deciding.add(deciding);
    let held = true;
    const release = (ok = true): void => {
      if (!held) return;
      held = false;
      this.written(ok);
    };
    this.queued();
    try {
      this.hooks.changed();
      const decision = await this.decide(target, name);
      if (decision === undefined) return release(false);
      if (decision === "gone") return;
      let source: Source | undefined;
      // Taken before a quit, it is written; after a dialog the quit has its say.
      let taken = true;
      if ("ask" in decision) {
        if (this.closing) return;
        release();
        source = await decision.ask();
        if (source === undefined) return;
        taken = false;
      } else source = decision.source;
      // The grid may have changed while the library was read or a dialog was open.
      const row = this.editable(target, "mcp", name, taken);
      if (row === undefined || row.cells[target] !== "none") return;
      this.deciding.delete(deciding);
      const written = this.flip(target, "mcp", name, toggle(target, row, source), taken);
      release();
      await written;
    } catch (e) {
      this.hooks.status("error", messageOf(e));
      release(false);
    } finally {
      release();
      if (this.deciding.delete(deciding)) this.hooks.changed();
    }
  }

  /** Shows the edit at once and queues its write. */
  private flip(target: string, kind: Kind, name: string, args: string[], taken = false): Promise<void> {
    // A click taken before a quit is still written.
    if (this.closing && !taken) return Promise.resolve();
    const edit: Edit = { suit: target, kind, name, own: args[2] === "--add" };
    this.pending.push(edit);
    this.queued();
    const written = this.queue.push(async () => {
      let ok = false;
      try {
        const done = await suit(args);
        ok = true;
        // Written: it stays shown even if the read below fails.
        if (this.base !== undefined) this.base = apply(this.base, edit);
        this.note(done);
      } catch (e) {
        this.hooks.status("error", messageOf(e));
      }
      this.written(ok);
      this.pending.splice(this.pending.indexOf(edit), 1);
      this.hooks.changed();
      await this.readGrid();
    });
    // After the push: a read asked for by this draw waits for the write.
    this.hooks.changed();
    return written;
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

  /** Deletes an item from the library; its unwritten note goes with it. */
  removeItem(ref: string): Promise<boolean> {
    return this.write(["library", "remove", ref]);
  }

  /** The row of a cell that may be written, else `undefined`. `taken`: clicked before a quit. */
  private editable(target: string, kind: Kind, name: string, taken = false): Row | undefined {
    if (this.closing && !taken) return undefined;
    const grid = this.grid();
    const column = grid?.columns.find((c) => c.name === target);
    if (column === undefined || column.readOnly || column.busy) return undefined;
    const row = grid!.groups.flatMap((g) => g.rows).find((r) => r.kind === kind && r.name === name);
    return row === undefined || row.cells[target] === "inherited" ? undefined : row;
  }

  /**
   * Which settings a tick of an mcp server gets. `undefined`: it can't be
   * added, and why was said. `"gone"`: the cell is no longer there to tick.
   * Reads the library in turn with the writes, so that a copy an untick has just
   * kept is seen.
   */
  private async decide(target: string, name: string): Promise<Decision | "gone" | undefined> {
    let library: LibraryJson;
    try {
      library = (await this.read(["library"])) as LibraryJson;
    } catch (e) {
      this.hooks.status("error", messageOf(e));
      return undefined;
    }
    const row = this.editable(target, "mcp", name, true);
    if (row === undefined || row.cells[target] !== "none") return "gone";
    const server = library.mcp.find((m) => m.name === name);
    if (server?.error !== undefined) {
      this.hooks.status("error", `Can’t add the MCP server “${name}”: ${server.error}`);
      return undefined;
    }
    const from = donors(target, row).filter((donor) => !this.busy.includes(donor));
    const choices = sources(target, name, server, from);
    const [only] = choices;
    if (only === undefined) {
      if (server?.inLibrary) return {};
      this.hooks.status("error", `No other suit defines the MCP server “${name}”, so there is nothing to copy it from.`);
      return undefined;
    }
    // A lone kept copy the list gives to another suit's name may not be this suit's.
    const sure = only.flag === "--from" || server?.copies.find((c) => c.name === only.name)?.suit === target;
    if (choices.length === 1 && sure) return { source: only };
    if (choices.every((c) => c.flag === "--from")) {
      return {
        ask: async () => {
          const donor = await this.hooks.chooseDonor(target, name, from);
          return donor === undefined ? undefined : { flag: "--from", name: donor };
        },
      };
    }
    return { ask: () => this.hooks.chooseSettings(target, name, choices) };
  }

  /** While quitting, the status bar says that it is saving. */
  private note(answer: unknown): void {
    const text = said(answer);
    if (text !== "" && !this.closing) this.hooks.status("note", text);
  }

  /** Where the draft of `args` is kept, under the suit's name of now. `undefined`: what it is about is deleted. */
  private keyOf(args: string[]): string | undefined {
    if (args[0] === "note" && this.removed.has(args[1]!)) return undefined;
    if (args[0] !== "describe") return JSON.stringify(args);
    const name = this.renamedTo(args[1]!) ?? args[1]!;
    return this.moved.get(name) === null ? undefined : JSON.stringify(["describe", name]);
  }

  private saveDrafts(): void {
    for (const draft of this.drafts.values()) void this.send(draft);
  }

  private async send(draft: Draft): Promise<boolean> {
    let ok = true;
    this.sending++;
    await this.queue.push(async () => {
      // Its name may have changed, or it was written or dropped, while this waited.
      const key = JSON.stringify(draft.args);
      if (this.drafts.get(key) === draft) {
        const text = draft.text;
        try {
          const answer = await suit(draft.args, text);
          if (draft.args[0] === "describe") this.described(draft.args[1]!, (answer as { description?: string }).description);
          // Not one typed after this was discarded, and nothing newer than what was sent.
          if (this.drafts.get(key) === draft && draft.text === text) this.drafts.delete(key);
        } catch (e) {
          ok = false;
          draft.failed = true;
          if (this.closing) this.closing.failed = true;
          this.hooks.status("error", `Not saved: ${messageOf(e)}`);
        }
      }
      this.sending--;
      this.advance();
      this.hooks.changed();
    });
    return ok;
  }

  /** A written description is shown at once: a save reads nothing again. */
  private described(suitName: string, description: string | undefined): void {
    if (this.base === undefined || description === undefined) return;
    const columns = this.base.columns.map((c) => (c.name === suitName ? { ...c, description: description || undefined } : c));
    this.base = { ...this.base, columns };
  }

  /** The drafts of a suit that was renamed (`to`) or deleted. */
  private moveDrafts(suitName: string, to?: string): void {
    const draft = this.drafts.get(JSON.stringify(["describe", suitName]));
    if (draft === undefined) return;
    this.drafts.delete(JSON.stringify(draft.args));
    if (to === undefined) return;
    draft.args = ["describe", to];
    this.drafts.set(JSON.stringify(draft.args), draft);
  }

  /** `holds` is a suit whose cells are left alone until this is over. */
  private async write(args: string[], holds?: string): Promise<boolean> {
    let ok = false;
    if (this.closing) return ok;
    this.queued();
    if (holds !== undefined) this.busy.push(holds);
    const written = this.queue.push(async () => {
      try {
        const done = await suit(args);
        ok = true;
        this.note(done);
        const [command, name, to] = args as [string, string, string?];
        if (command === "rename") {
          this.moveDrafts(name, to);
          // The new name is in use again, whatever had it before.
          this.moved.delete(to!);
          this.moved.set(name, to!);
        } else if (command === "delete") {
          this.moveDrafts(name);
          this.moved.set(name, null);
        } else if (command === "new") this.moved.delete(name);
        else if (command === "library") {
          this.drafts.delete(JSON.stringify(["note", to!]));
          this.removed.add(to!);
        }
      } catch (e) {
        this.hooks.status("error", messageOf(e));
      }
      this.written(ok);
      await this.readGrid();
      if (holds !== undefined) {
        this.busy.splice(this.busy.indexOf(holds), 1);
        this.hooks.changed();
      }
    });
    if (holds !== undefined) this.hooks.changed();
    await written;
    return ok;
  }

  private queued(): void {
    this.writing++;
    this.report();
  }

  private report(): void {
    const dirty = this.writing > 0 || this.drafts.size > 0;
    if (dirty === this.dirty) return;
    this.dirty = dirty;
    this.hooks.unsaved(dirty);
  }

  private written(ok: boolean): void {
    if (!ok && this.closing) this.closing.failed = true;
    this.writing--;
    this.advance();
  }

  /** Once nothing is under way, a quit is answered. */
  private advance(): void {
    this.report();
    if (this.closing === undefined || this.writing > 0 || this.sending > 0) return;
    const { settle, failed } = this.closing;
    // Typed since the quit came: written too, before it goes through.
    if (!failed && this.drafts.size > 0) return this.saveDrafts();
    // After a failure the app stays open: edits are taken and reads run again.
    if (failed) {
      this.closing = undefined;
      // Writes answered during the quit were not read back.
      void this.reload();
    }
    settle(!failed);
  }

  private async readGrid(): Promise<void> {
    // A quit does not wait for a read, and nothing would be left to show it.
    if (this.closing) return;
    let fresh = false;
    try {
      this.base = await refresh();
      fresh = true;
    } catch (e) {
      this.hooks.status("error", messageOf(e));
    }
    this.stale = !fresh;
    this.hooks.changed();
    // Shown now, so the panel has followed: the old names are done with.
    if (fresh) {
      this.moved.clear();
      this.removed.clear();
    }
  }
}
