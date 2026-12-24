/**
 * The docked panel: its frame, its width and its full page. What it shows about
 * the selection comes from a `PanelContent`, one per selection.
 *
 * Content nodes are patched in place (`patchChildren`), so they must carry no
 * listeners: give them `data-action` and handle events in `on`. A redraw keeps
 * what was typed into a field; a new selection or tab gets new nodes.
 */

import { type Drafts } from "./actions";
import { type Grid, type Row } from "./grid";
import { icon, type IconName } from "./icons";
import { isNarrow, maxWidth, MIN_WIDTH, neighbours, PanelState, panelWidth, savedWidth, type Selection } from "./panel-state";
import { patchChildren } from "./patch";
import { el, KIND_ICONS, KIND_WORDS } from "./render";

/** What the content is given when a selection opens. */
export interface PanelHost {
  /** What is open, under its name of now: read it each time, a suit may be renamed. */
  readonly selection: Selection;
  /** Where typed text goes until it is written; it outlives this content. */
  readonly drafts: Drafts;
  /** `false` once this selection is no longer open: drop the answer. */
  wanted(): boolean;
  /** Draws again, after an answer. Does nothing when not `wanted`, or during a draw. */
  redraw(): void;
  showTab(tab: string): void;
  /** Opens something else in the panel, as a click in the grid would. */
  open(selection: Selection): void;
}

export interface PanelView {
  /** The tab shown: one of `tabs`, or `undefined` when there are none. */
  tab: string | undefined;
  /** The full page, not docked. */
  full: boolean;
  grid: Grid;
}

/**
 * The content of one selection. `tabs`, `lead`, `body` and `fullPage` run on every draw and
 * every read of the library: build from what is held, start reads in the
 * `OpenContent` call, and there call `host.redraw()` when the answer comes.
 */
export interface PanelContent {
  /**
   * `true` while there is no answer to draw: the panel shows one loading shape
   * in place of the name, `lead`, the tabs and the body or full page.
   */
  loading?(view: PanelView): boolean;
  tabs?(full: boolean): readonly string[];
  /** Under the name, above the tabs. */
  lead?(view: PanelView): Node[];
  body(view: PanelView): Node[];
  /**
   * With this, the full page is the content's alone below the bar: it replaces
   * the name, `lead`, the tabs and `body`. See `.split` in app.css.
   */
  fullPage?(view: PanelView): Node[];
  /** `click`, `input`, `change`, `keydown` and `focusout` from the lead and the body. */
  on?(event: Event): void;
  /**
   * Save the drafts now. Called before the selection goes (another one, close,
   * delete), before its suit is renamed and before a quit, so more than once.
   */
  onLeave?(): void;
  /** The open suit has a new name. The content and what was typed in it stay. */
  onRename?(to: string): void;
  /** The window has focus again: what changes outside the app is read again. */
  refresh?(): void;
}

export type OpenContent = (host: PanelHost) => PanelContent;

const rowOf = (grid: Grid, at: Selection): Row | undefined =>
  at.type === "suit" ? undefined : grid.groups.flatMap((g) => g.rows).find((r) => r.kind === at.kind && r.name === at.name);

function kindOf(grid: Grid, at: Selection): { word: string; icon: IconName } {
  if (at.type === "suit") return { word: "Suit", icon: "suit" };
  if (rowOf(grid, at)?.available) return { word: "New skill", icon: "New skills" };
  return { word: KIND_WORDS[at.kind], icon: KIND_ICONS[at.kind] };
}

const bone = (kind = ""): HTMLElement => el("span", { class: `bone ${kind}`.trim(), "aria-hidden": "true" });

/** What stands for the name, the tabs and the blocks while they are read. */
function skeleton(type: Selection["type"], full: boolean, token: number): HTMLElement {
  const headline = () => el("div", { class: "headline" }, bone("title"), bone("lead-line"));
  const block = () => el("div", { class: "block" }, bone("head"), bone(), bone("short"));
  const tabs = () => el("div", { class: "tabs" }, bone("tab-name"), bone("tab-name"), bone("tab-name"));
  // A suit starts with its description, which is a field.
  const first = () => (type === "suit" ? el("div", { class: "block" }, bone("head"), bone("field"), bone("short")) : block());
  const shape = full
    ? [el("div", { class: "split" }, el("div", { class: "reader" }, headline(), block(), block()), el("div", { class: "context" }, first(), block(), block()))]
    : [headline(), tabs(), first(), block(), block()];
  // Keyed by the selection, so that the next one is held back anew.
  return el("div", { class: `panel-body skeleton ${type}`, "data-key": `loading ${token} ${full}`, role: "status" }, el("span", { class: "sr" }, "Loading…"), ...shape);
}

const WIDTH_KEY = "strongsuit.panelWidth";
/** How far one arrow key moves the divider. */
const STEP = 16;

function storedWidth(): number | undefined {
  try {
    return savedWidth(localStorage.getItem(WIDTH_KEY));
  } catch {
    return undefined;
  }
}

export interface PanelParts {
  aside: HTMLElement;
  divider: HTMLElement;
  content: OpenContent;
  drafts: Drafts;
  /** The new name of a suit whose rename the grid does not show yet. */
  renamedTo(name: string): string | undefined;
  /** The selections of this type in order: as the grid shows them, and all of them. */
  order(type: Selection["type"]): { shown: Selection[]; all: Selection[] };
  /** The selection or the layout changed: call `sync` with the grid. */
  changed(): void;
  /** A button of the panel was used. */
  acted(): void;
  /** Previous or next was picked. */
  stepped(to: Selection): void;
  /** Focus goes back to the grid, to the name of `from`. */
  leave(from: Selection): void;
}

export class Panel {
  private readonly state = new PanelState();
  private content: { token: number; of: PanelContent } | undefined;
  private grid: Grid | undefined;
  private width = storedWidth();
  private drawing = false;
  private shown = "";
  private readonly bar = el("div", { class: "panel-bar" });
  private readonly scroll = el("div", { class: "panel-scroll" });

  constructor(private readonly parts: PanelParts) {
    const { aside, divider } = parts;
    aside.append(this.bar, this.scroll);
    aside.addEventListener("click", (event) => this.click(event));
    for (const type of ["input", "change", "keydown", "focusout"]) aside.addEventListener(type, (event) => this.forward(event));
    this.resizable(divider);
  }

  get selection(): Selection | undefined {
    return this.state.selection;
  }

  /** The panel has the whole window: the grid is not to be seen. */
  get covers(): boolean {
    return this.selection !== undefined && (this.state.full || isNarrow(window.innerWidth));
  }

  holdsFocus(): boolean {
    const active = document.activeElement;
    return active !== null && (this.parts.aside.contains(active) || this.parts.divider === active);
  }

  /** To "Back to grid", for when the grid is covered. */
  focusBack(): void {
    this.button("panel-back")?.focus();
  }

  open(selection: Selection): void {
    if (!this.state.open(selection)) return;
    this.settle();
    this.parts.changed();
  }

  /** Esc: from the full page to docked, then closed. */
  escape(): void {
    this.back(() => this.state.escape(isNarrow(window.innerWidth)));
  }

  close(): void {
    this.back(() => this.state.close());
  }

  /** Toward the grid. Focus follows only if it was here, or nowhere. */
  private back(step: () => void): void {
    const from = this.selection;
    if (from === undefined) return;
    const follow = this.holdsFocus() || document.activeElement === document.body;
    step();
    this.settle();
    this.parts.changed();
    if (follow) this.parts.leave(from);
  }

  /** Saves what is unsaved, of one selection or of whatever is open. */
  flush(only?: Selection): void {
    if (only !== undefined && (only.type !== this.selection?.type || only.name !== this.selection.name)) return;
    this.content?.of.onLeave?.();
  }

  refresh(): void {
    this.content?.of.refresh?.();
  }

  /** Draws the panel for this grid, following a rename and closing on a delete. */
  sync(grid: Grid): "same" | "followed" | "closed" {
    this.grid = grid;
    const what = this.state.reconcile(grid, this.parts.renamedTo);
    this.settle();
    if (what === "followed") this.content?.of.onRename?.(this.selection!.name);
    this.render();
    return what;
  }

  /** Lays out and draws again: also after the window was resized. */
  render(): void {
    const { aside, divider } = this.parts;
    const at = this.selection;
    const full = this.covers;
    // Stays on in the full page, so the grid underneath is laid out as before.
    document.body.classList.toggle("docked", at !== undefined);
    document.body.classList.toggle("full", full);
    aside.hidden = at === undefined;
    divider.hidden = at === undefined || full;
    this.size();
    if (at === undefined || this.grid === undefined || this.drawing) return;
    // A content that asks for a redraw while being drawn gets none.
    this.drawing = true;
    try {
      this.draw(at, full);
    } finally {
      this.drawing = false;
    }
  }

  private draw(at: Selection, full: boolean): void {
    const { aside } = this.parts;
    const focused = aside.contains(document.activeElement);
    const { token } = this.state;
    this.content ??= { token, of: this.parts.content(this.host(at, token)) };
    const content = this.content.of;
    const tabs = content.tabs?.(full) ?? [];
    const tab = tabs.find((t) => t === this.state.tab) ?? tabs[0];
    const view: PanelView = { tab, full, grid: this.grid! };

    patchChildren(this.bar, this.barNodes(at, full));
    if (content.loading?.(view)) {
      this.scroll.classList.toggle("paged", full);
      patchChildren(this.scroll, [skeleton(at.type, full, token)]);
      this.keep(`${token} loading`, focused);
      return;
    }
    const own = full ? content.fullPage?.(view) : undefined;
    this.scroll.classList.toggle("paged", own !== undefined);
    if (own !== undefined) {
      patchChildren(this.scroll, [el("div", { class: "panel-body", "data-key": `page ${token}` }, ...own)]);
      this.keep(`${token} page`, focused);
      return;
    }
    const name = at.type === "item" && at.kind === "commands" ? `/${at.name}` : at.name;
    const nodes: HTMLElement[] = [
      el("div", { class: "headline", "data-key": `head ${token}` }, el("h2", {}, name), ...(content.lead?.(view) ?? [])),
    ];
    if (tabs.length > 0) {
      const picks = tabs.map((t) =>
        el("button", { type: "button", class: "tab", "data-key": t, "data-action": "panel-tab", "data-name": t, "aria-pressed": String(t === tab) }, t),
      );
      nodes.push(el("div", { class: "tabs", "data-key": `tabs ${token}` }, ...picks));
    }
    nodes.push(el("div", { class: "panel-body", "data-key": `body ${token} ${tab ?? ""}` }, ...content.body(view)));
    patchChildren(this.scroll, nodes);
    this.keep(`${token} ${tab ?? ""}`, focused);
  }

  /** After a draw: a new page starts at its top, and focus stays in the panel. */
  private keep(shown: string, focused: boolean): void {
    const { aside } = this.parts;
    if (shown !== this.shown) this.scroll.scrollTop = 0;
    this.shown = shown;
    // A focused node that went takes the focus with it.
    if (focused && !aside.contains(document.activeElement)) this.button("panel-close")?.focus();
  }

  private host(selection: Selection, token: number): PanelHost {
    const state = this.state;
    let last = selection;
    return {
      get selection() {
        if (state.wanted(token)) last = state.selection!;
        return last;
      },
      drafts: this.parts.drafts,
      wanted: () => this.state.wanted(token),
      redraw: () => {
        if (this.state.wanted(token)) this.render();
      },
      showTab: (tab) => {
        if (!this.state.wanted(token)) return;
        this.state.showTab(tab);
        this.render();
      },
      open: (to) => this.open(to),
    };
  }

  /** Lets go of the content of a selection that is no longer the one open. */
  private settle(): void {
    const old = this.content;
    if (old === undefined || this.state.wanted(old.token)) return;
    this.content = undefined;
    old.of.onLeave?.();
  }

  private barNodes(at: Selection, full: boolean): HTMLElement[] {
    const narrow = isNarrow(window.innerWidth);
    const kind = kindOf(this.grid!, at);
    const { shown, all } = this.parts.order(at.type);
    const { previous, next } = neighbours(at, shown, all);
    const button = (action: string, name: IconName, label: string, off = false) =>
      el(
        "button",
        { type: "button", class: "tiny", "data-key": action, "data-action": action, title: label, "aria-label": label, "aria-disabled": off ? "true" : undefined },
        icon(name, 17),
      );
    const nodes: HTMLElement[] = [
      el("span", { class: "kicker", "data-key": "kind" }, icon(kind.icon, 18), kind.word),
      el("span", { class: "fill", "data-key": "fill" }),
      button("panel-prev", "up", `Previous ${at.type}`, previous === undefined),
      button("panel-next", "down", `Next ${at.type}`, next === undefined),
    ];
    if (!narrow) nodes.push(full ? button("panel-dock", "dock", "Dock details") : button("panel-expand", "expand", "Open full page"));
    nodes.push(button("panel-close", "close", "Close details"));
    if (full) {
      nodes.unshift(el("button", { type: "button", class: "back", "data-key": "panel-back", "data-action": "panel-back" }, icon("back", 17), "Back to grid"));
    }
    return nodes;
  }

  private button(action: string): HTMLElement | null {
    return this.parts.aside.querySelector<HTMLElement>(`[data-action="${action}"]`);
  }

  private click(event: Event): void {
    const button = (event.target as Element).closest<HTMLButtonElement>("button");
    // WebKit does not focus a button on click.
    button?.focus({ preventScroll: true });
    const { action = "", name = "" } = button?.dataset ?? {};
    if (!action.startsWith("panel-")) return this.forward(event);
    this.parts.acted();
    if (button!.getAttribute("aria-disabled") === "true") return;
    if (action === "panel-close") this.close();
    else if (action === "panel-back") this.escape();
    else if (action === "panel-tab") {
      this.state.showTab(name);
      this.render();
    } else if (action === "panel-expand" || action === "panel-dock") {
      this.state.full = action === "panel-expand";
      this.parts.changed();
      this.button(this.state.full ? "panel-dock" : "panel-expand")?.focus();
    } else this.step(action === "panel-prev" ? "previous" : "next");
  }

  private step(way: "previous" | "next"): void {
    const at = this.selection;
    if (at === undefined) return;
    const { shown, all } = this.parts.order(at.type);
    const to = neighbours(at, shown, all)[way];
    if (to === undefined) return;
    this.open(to);
    this.parts.stepped(to);
  }

  private forward(event: Event): void {
    // A node leaving during a draw fires `focusout`: not the user's.
    if (this.drawing) return;
    if (this.scroll.contains(event.target as Node)) this.content?.of.on?.(event);
  }

  private size(): void {
    const { aside, divider } = this.parts;
    const width = panelWidth(this.width, window.innerWidth);
    aside.parentElement!.style.setProperty("--panel", `${width}px`);
    divider.setAttribute("aria-valuemin", String(MIN_WIDTH));
    divider.setAttribute("aria-valuemax", String(maxWidth(window.innerWidth)));
    divider.setAttribute("aria-valuenow", String(width));
  }

  private setWidth(width: number): void {
    // What fits now is what is kept: the owner saw no more than that.
    this.width = Math.max(MIN_WIDTH, Math.min(maxWidth(window.innerWidth), width));
    this.size();
    this.parts.changed();
  }

  private remember(): void {
    try {
      if (this.width !== undefined) localStorage.setItem(WIDTH_KEY, String(this.width));
    } catch {
      // Not remembered, then.
    }
  }

  private resizable(divider: HTMLElement): void {
    let start: { x: number; width: number } | undefined;
    divider.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      divider.focus();
      start = { x: event.clientX, width: panelWidth(this.width, window.innerWidth) };
      divider.setPointerCapture(event.pointerId);
    });
    divider.addEventListener("pointermove", (event) => {
      if (start !== undefined) this.setWidth(start.width + start.x - event.clientX);
    });
    // Ends the drag however it ends.
    divider.addEventListener("lostpointercapture", () => {
      if (start !== undefined) this.remember();
      start = undefined;
    });
    divider.addEventListener("keydown", (event) => {
      const way = event.key === "ArrowLeft" ? 1 : event.key === "ArrowRight" ? -1 : 0;
      if (way === 0 || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      this.setWidth(panelWidth(this.width, window.innerWidth) + way * STEP);
      this.remember();
    });
  }
}
