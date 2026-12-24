/**
 * What the panel shows about a suit. All but the sessions comes from the grid,
 * so it is never older than the grid. Names, descriptions, folders and CLI
 * messages are untrusted and reach the page as text only.
 */

import { type Column, type Grid, type Group, type Kind, type Row } from "./grid";
import { icon } from "./icons";
import { plain, plainText } from "./markdown";
import { type OpenContent, type PanelHost, type PanelView } from "./panel";
import { el, KIND_ICONS } from "./render";

export interface SessionRow {
  id: string;
  suits: string[];
  harness: string;
  cwd: string;
  startedAt: string;
  running: boolean;
}

/** `suit sessions --suit <s> --json`, newest first. */
export interface SessionsJson {
  state: "ok";
  sessions: SessionRow[];
}

export interface SuitDeps {
  /** In turn with the writes, so that a rename is done before it is read by name. */
  sessions(suit: string): Promise<SessionsJson>;
  openReview(suit: string): void;
}

/** How long after the last key a description is written. */
const SAVE_AFTER_MS = 1000;
const POLL_MS = 15_000;
/** Sessions shown besides the running ones. */
const RECENT = 10;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HARNESS: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** When a session started, shorter the nearer it is. */
function started(iso: string, now = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const time = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const ago = Math.round((midnight(now) - midnight(at)) / 86_400_000);
  if (ago === 0) return `Started ${time}`;
  if (ago === 1) return `Started yesterday, ${time}`;
  if (ago > 1 && ago < 7) return `Started ${DAYS[at.getDay()]}, ${time}`;
  const year = at.getFullYear() === now.getFullYear() ? "" : ` ${at.getFullYear()}`;
  return `Started ${at.getDate()} ${MONTHS[at.getMonth()]}${year}, ${time}`;
}

const folder = (cwd: string): string => cwd.split(/[\\/]/).filter((part) => part !== "").pop() ?? cwd;

function block(key: string, title: string, children: (Node | string)[], count?: number): HTMLElement {
  const h3 = el("h3", {}, title, ...(count === undefined ? [] : [el("span", { class: "n" }, String(count))]));
  return el("section", { class: "block", "data-key": key }, el("div", { class: "section-head" }, h3), ...children);
}

/** The groups of the grid, with only what the suit has. */
const itemsOf = (grid: Grid, suit: string): Group[] =>
  grid.groups
    .map((g) => ({ title: g.title, rows: g.rows.filter((r) => r.cells[suit] !== undefined && r.cells[suit] !== "none") }))
    .filter((g) => g.rows.length > 0);

function sessionNode(s: SessionRow): HTMLElement {
  const top = el(
    "div",
    { class: "session-top" },
    icon("folder", 16),
    el("span", { class: "folder" }, plain(folder(s.cwd))),
    el("span", { class: "source" }, HARNESS[s.harness] ?? plain(s.harness)),
  );
  return el("li", { class: "session", "data-key": s.id, title: plain(s.cwd) }, top, el("p", { class: "dim" }, started(s.startedAt)));
}

export const suitContent =
  (deps: SuitDeps): OpenContent =>
  (host: PanelHost) => {
    const current = (): string => host.selection.name;
    const describeArgs = (): string[] => ["describe", current()];
    let sessions: SessionRow[] | undefined;
    let failed: string | undefined;
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    /** Counts the reads asked for: only the answer to the last one counts. */
    let asked = 0;
    let reading = false;

    function load(): void {
      const mine = ++asked;
      reading = true;
      const answered = (take: () => void): void => {
        if (mine !== asked) return;
        reading = false;
        if (!host.wanted()) return;
        take();
        host.redraw();
      };
      deps.sessions(current()).then(
        (answer) =>
          answered(() => {
            sessions = answer.sessions;
            failed = undefined;
          }),
        (e: unknown) => answered(() => (failed = e instanceof Error ? e.message : String(e))),
      );
    }

    /** One read at a time: a slow one is not piled up on. */
    function poll(): void {
      if (!host.wanted()) clearInterval(pollTimer);
      else if (!reading) load();
    }

    async function save(): Promise<void> {
      clearTimeout(saveTimer);
      if (host.drafts.draft(describeArgs()) === undefined) return;
      await host.drafts.save(describeArgs());
      host.redraw();
    }

    const columnOf = (grid: Grid): Column | undefined => grid.columns.find((c) => c.name === current());

    function state({ grid }: PanelView): Node[] {
      const column = columnOf(grid);
      if (column === undefined) return [];
      const parents = column.parents.map((parent) => {
        const words = [icon("inherit", 15), `Extends ${plain(parent)}`];
        return grid.columns.some((c) => c.name === parent)
          ? el("button", { type: "button", class: "link", "data-key": `parent ${parent}`, "data-action": "open-suit", "data-name": parent }, ...words)
          : el("span", { class: "warned", "data-key": `parent ${parent}` }, ...words, " (missing)");
      });
      const review =
        column.state === "current"
          ? // A way in all the same: what was left out can be approved there.
            el("button", { type: "button", class: "link", "data-key": "state", "data-action": "review" }, icon("check", 15), "Approved · Review again")
          : column.state === "unavailable"
            ? el("span", { class: "warned", "data-key": "state" }, icon("warn", 15), "Could not load")
            : el(
                "button",
                { type: "button", class: "link review", "data-key": "state", "data-action": "review" },
                icon("warn", 15),
                column.state === "drifted" ? "Needs review: changed" : "Needs review",
                icon("right", 13),
              );
      return [
        el(
          "div",
          { class: "suit-state", "data-key": "suit-state" },
          ...(parents.length > 0 ? parents : [el("span", { "data-key": "no-parent" }, "No parent suit")]),
          ...(column.readOnly ? [el("span", { "data-key": "locked" }, icon("lock", 14), "Read-only")] : []),
          review,
        ),
      ];
    }

    function description(column: Column): Node {
      const draft = host.drafts.draft(describeArgs());
      // An unwritten text is shown even if the suit has turned read-only since.
      if (column.readOnly && draft === undefined) {
        return block("description", "Description", [el("p", { class: "user-text" }, plainText(column.description ?? "No description."))]);
      }
      const unsaved = host.drafts.failed(describeArgs());
      return block("description", "Description", [
        // As child text: what is typed after stays, whatever a redraw puts here.
        el("textarea", { "data-description": true, rows: "4", "aria-label": "Description", placeholder: "Add a description…" }, draft ?? column.description ?? ""),
        el("p", { class: unsaved ? "warned" : "dim" }, unsaved ? "Not saved. Your text is kept here." : "Saved as you type, as one line."),
      ]);
    }

    function itemRow(row: Row): HTMLElement {
      const from = row.inheritedFrom[current()];
      const name = row.kind === "commands" ? `/${row.name}` : row.name;
      return el(
        "button",
        { type: "button", class: "member entry", "data-key": `${row.kind}:${row.name}`, "data-action": "open-item", "data-kind": row.kind, "data-name": row.name },
        el("span", { class: "entry-name" }, plain(name)),
        ...(from === undefined ? [] : [el("span", { class: "source" }, icon("inherit", 14), `From ${plain(from)}`)]),
      );
    }

    function items(grid: Grid): Node[] {
      const groups = itemsOf(grid, current());
      if (groups.length === 0) return [block("none", "Items", [el("p", { class: "dim" }, "No items yet. Tick a cell in the grid to add one.")])];
      return groups.map((g) => block(g.title, g.title, [el("div", { class: "entries" }, ...g.rows.map(itemRow))], g.rows.length));
    }

    function count(grid: Grid): Node {
      const n = itemsOf(grid, current()).reduce((sum, g) => sum + g.rows.length, 0);
      const words = `${n} ${n === 1 ? "item" : "items"} in this suit`;
      const button = el("button", { type: "button", class: "link wide", "data-action": "show-items" }, icon(KIND_ICONS.skills, 15), words, el("span", { class: "fill" }), icon("right", 14));
      return el("div", { class: "block", "data-key": "count" }, button);
    }

    const list = (rows: SessionRow[]): Node => el("ul", { class: "sessions" }, ...rows.map(sessionNode));

    function sessionBlocks(): Node[] {
      const warning = failed === undefined ? [] : [el("p", { class: "warned", "data-key": "failed" }, `Could not read the sessions. ${plain(failed)}`)];
      if (sessions === undefined) return failed === undefined ? [el("p", { class: "dim", "data-key": "loading" }, "Loading sessions…")] : warning;
      if (sessions.length === 0) {
        const how = [el("p", {}, "Start the first one in a terminal."), el("code", { class: "box" }, `suit run ${plain(current())}`)];
        return [...warning, block("no-sessions", "No sessions yet", how)];
      }
      const running = sessions.filter((s) => s.running);
      const others = sessions.filter((s) => !s.running).slice(0, RECENT);
      const active = running.length > 0 ? list(running) : el("p", { class: "dim" }, "No active sessions.");
      return [
        ...warning,
        block("active", "Active sessions", [active], running.length),
        ...(others.length > 0 ? [block("recent", "Recent sessions", [list(others)])] : []),
      ];
    }

    function act(node: HTMLElement): void {
      const { action, name, kind } = node.dataset;
      if (action === "open-suit") host.open({ type: "suit", name: name! });
      else if (action === "open-item") host.open({ type: "item", kind: kind as Kind, name: name! });
      else if (action === "show-items") host.showTab("Items");
      else if (action === "review") deps.openReview(current());
    }

    const pollTimer = setInterval(poll, POLL_MS);
    load();

    return {
      tabs: (full) => (full ? [] : ["Overview", "Items", "Sessions"]),
      lead: (view) => state(view),
      body({ tab, grid }) {
        const column = columnOf(grid);
        if (column === undefined) return [];
        if (tab === "Items") return items(grid);
        if (tab === "Sessions") return sessionBlocks();
        return [description(column), count(grid), ...sessionBlocks()];
      },
      fullPage(view) {
        const column = columnOf(view.grid);
        if (column === undefined) return [];
        const title = el("div", { class: "headline", "data-key": "head" }, el("h2", {}, current()), ...state(view));
        const reader = el("div", { class: "reader", "data-key": "reader" }, title, ...items(view.grid));
        const context = el("div", { class: "context", "data-key": "context" }, description(column), ...sessionBlocks());
        return [el("div", { class: "split" }, reader, context)];
      },
      on(event) {
        const target = event.target as HTMLElement;
        if (target.dataset.description !== undefined) {
          if (event.type === "input") {
            host.drafts.type(describeArgs(), (target as HTMLTextAreaElement).value);
            clearTimeout(saveTimer);
            saveTimer = setTimeout(() => void save(), SAVE_AFTER_MS);
          } else if (event.type === "focusout") void save();
          return;
        }
        const node = target.closest<HTMLElement>("[data-action]");
        if (node !== null && event.type === "click") act(node);
      },
      onLeave() {
        void save();
        // Also asked before a rename or a quit, when the panel stays.
        if (!host.wanted()) clearInterval(pollTimer);
      },
      onRename: () => load(),
      refresh: poll,
    };
  };
