/**
 * Draws the grid. CLI strings (names, descriptions) only ever reach the page as
 * text nodes and attribute values, never as HTML.
 */

import { type Column, type Grid, type Kind, type Row } from "./grid";
import { icon, type IconName } from "./icons";
import { type Selection } from "./panel-state";
import { patchChildren } from "./patch";

type Attrs = Record<string, string | boolean | undefined>;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

export interface View {
  /** Tall rows with the kind under each name, and no group headings. */
  small: boolean;
  /** Titles of the groups shown closed. */
  closed: ReadonlySet<string>;
  /** Rows by name: ascending, descending, or the library's own order. */
  descending: boolean | undefined;
  /** What to say when there is no row. */
  empty: "library" | "matches" | undefined;
  /** What the panel has open, marked in the grid. */
  picked?: Selection | undefined;
}

export const KIND_WORDS: Record<Kind, string> = { skills: "Skill", commands: "Command", agents: "Agent", rules: "Rule", mcp: "MCP server" };
export const KIND_ICONS: Record<Kind, IconName> = { skills: "Skills", commands: "Commands", agents: "Agents", rules: "Rules", mcp: "MCP servers" };

const cellRole = (role: string, cls: string, ...children: (Node | string)[]) => el("div", { role, class: cls }, ...children);

function header(column: Column, picked: boolean): HTMLElement {
  const name = el(
    "button",
    { type: "button", class: "sn", title: column.name, "data-action": "suit", "data-suit": column.name, "aria-current": picked ? "true" : undefined },
    column.name,
  );
  const cell = cellRole("columnheader", `col${column.readOnly ? " locked" : ""}${picked ? " picked" : ""}`);
  cell.setAttribute("data-key", column.name);
  if (column.readOnly) cell.append(icon("lock", 13), el("span", { class: "sr" }, "read-only"));
  if (column.state === "unavailable") cell.append(icon("warn", 13), el("span", { class: "sr" }, "could not load"));
  cell.append(
    name,
    el(
      "button",
      { type: "button", class: "menu", disabled: column.busy, "data-action": "menu", "data-suit": column.name, "aria-haspopup": "menu", "aria-label": `${column.name} menu` },
      icon("more", 15),
    ),
  );
  return cell;
}

function tick(row: Row, column: Column): HTMLElement {
  const state = row.cells[column.name] ?? "none";
  const parent = state === "inherited" ? row.inheritedFrom[column.name] : undefined;
  const hint =
    parent === undefined ? undefined : `Inherited from ${parent}. ${column.readOnly ? "This suit is read-only." : `Change it in ${parent}.`}`;
  const said = hint ?? (state === "own" ? "included" : "not included");
  const editable = !column.readOnly && !column.busy && state !== "inherited";
  const mark = el("span", { class: "mark", "aria-hidden": "true" });
  if (state === "own") mark.append(icon("check", 13));
  if (state === "inherited") mark.append(icon("inherit", 17));
  const button = el(
    "button",
    {
      type: "button",
      class: `tick ${state}${editable ? " editable" : ""}${column.busy || row.pending?.includes(column.name) ? " busy" : ""}`,
      "data-nav": true,
      tabindex: "-1",
      "data-action": "cell",
      "data-suit": column.name,
      "data-kind": row.kind,
      "data-name": row.name,
      "data-state": state,
      "data-tip": hint,
      "aria-label": `${column.name}: ${row.name} (${KIND_WORDS[row.kind]}), ${said}${column.readOnly ? ", read-only" : ""}`,
      "aria-pressed": state === "inherited" ? undefined : String(state === "own"),
      // Stays focusable, so arrow keys cross it and the hint can be reached.
      "aria-disabled": editable ? undefined : "true",
    },
    mark,
  );
  const cell = cellRole("gridcell", column.readOnly ? "slot locked" : "slot", button);
  cell.setAttribute("data-key", column.name);
  return cell;
}

function itemRow(row: Row, columns: Column[], small: boolean, picked: Selection | undefined): HTMLElement {
  const open = picked?.type === "item" && picked.kind === row.kind && picked.name === row.name;
  const shown = row.kind === "commands" ? `/${row.name}` : row.name;
  const name = el("span", { class: row.kind === "commands" ? "nm mono" : "nm" }, shown);
  const button = el("button", {
    type: "button",
    class: "item",
    "data-nav": true,
    tabindex: "-1",
    "data-action": "item",
    "data-kind": row.kind,
    "data-name": row.name,
    "aria-current": open ? "true" : undefined,
    "data-tip": row.description === undefined ? undefined : `${shown}\n${row.description}`,
    title: row.description === undefined ? row.name : undefined,
    "aria-label": [shown, KIND_WORDS[row.kind], row.available ? "not in the library yet" : "", row.description ?? ""].filter(Boolean).join(", "),
  });
  if (small) {
    const kind = row.available ? "New skill" : KIND_WORDS[row.kind];
    button.append(
      icon(row.available ? "New skills" : KIND_ICONS[row.kind], 18),
      el("span", { class: "stack" }, name, el("span", { class: row.available ? "kind fresh" : "kind" }, kind)),
    );
  } else {
    button.append(name);
  }
  return el("div", { role: "row", class: open ? "line data picked" : "line data", "data-row": true, "data-key": `${row.kind}:${row.name}` }, cellRole("rowheader", "first", button), ...columns.map((c) => tick(row, c)));
}

/** Arrows to the suit columns out of view. Hidden until the grid is wider than its frame. */
function pan(): HTMLElement {
  const arrow = (side: "left" | "right") =>
    el("button", { type: "button", "data-action": "pan", "data-name": side, "aria-label": `Show suits to the ${side}` }, icon(side, 15));
  return el("span", { class: "pan", hidden: true }, arrow("left"), arrow("right"));
}

function headRow(columns: Column[], view: View): HTMLElement {
  const { descending, picked } = view;
  const said = descending === undefined ? "library order" : descending ? "name, Z to A" : "name, A to Z";
  const sort = el("button", { type: "button", class: "sort", "data-action": "sort", "aria-label": `Item, sorted by ${said}. Change order` }, "Item", icon("sort", 13));
  return el("div", { role: "row", class: "line heads", "data-key": "heads" }, cellRole("columnheader", "first", sort, pan()), ...columns.map((c) => header(c, picked?.type === "suit" && picked.name === c.name)));
}

function note(view: View, columns: Column[]): HTMLElement | undefined {
  if (view.empty === "library") {
    return el("div", { class: "note" }, el("p", {}, "The library is empty. Add to it with:"), el("code", {}, "suit import <path>"));
  }
  if (view.empty === "matches") {
    return el("div", { class: "note" }, el("p", {}, "No items match."), el("button", { type: "button", class: "link", "data-action": "clear" }, "Clear search and filters"));
  }
  if (columns.length === 0) return el("div", { class: "note short" }, el("p", {}, "No suits yet. Make one with New suit."));
  return undefined;
}

function sheet(grid: Grid, view: View): HTMLElement {
  const { columns } = grid;
  const node = el("div", { role: "grid", "data-key": "sheet", class: view.small ? "sheet small" : "sheet", "aria-label": "Items in each suit" }, headRow(columns, view));
  const extra = note(view, columns);
  if (extra !== undefined) node.append(el("div", { role: "row", "data-key": "note" }, cellRole("gridcell", "", extra)));
  // Without headings every row shares one group, so the shading still alternates.
  if (view.small) {
    node.append(el("div", { role: "rowgroup", "data-key": "all" }, ...grid.groups.flatMap((g) => g.rows.map((row) => itemRow(row, columns, true, view.picked)))));
  }
  for (const group of view.small ? [] : grid.groups) {
    const body = el("div", { role: "rowgroup", class: "group", "data-key": group.title });
    const closed = view.closed.has(group.title);
    const toggle = el(
      "button",
      { type: "button", class: "fold", "data-action": "fold", "data-name": group.title, "aria-expanded": String(!closed) },
      icon(group.title as IconName, 16),
      el("span", {}, group.title),
      el("span", { class: "n" }, String(group.rows.length)),
      icon(closed ? "right" : "down", 14),
    );
    body.append(el("div", { role: "row", class: "heading", "data-key": "heading" }, cellRole("gridcell", "", toggle)));
    if (!closed) body.append(...group.rows.map((row) => itemRow(row, columns, false, view.picked)));
    node.append(body);
  }
  node.style.setProperty("--suits", String(columns.length));
  return node;
}

export const focusKey = (node: Element): string =>
  JSON.stringify(["data-action", "data-suit", "data-kind", "data-name"].map((a) => node.getAttribute(a)));

/** Makes one cell or name the grid's tab stop: the one matching `key`, else the first. */
export function setTabStop(root: HTMLElement, key: string | undefined): void {
  const all = [...root.querySelectorAll<HTMLElement>("[data-nav]")];
  const stop = all.find((n) => focusKey(n) === key) ?? all[0];
  // Written only where it differs: every write is a change to the node.
  for (const n of all) {
    const index = n === stop ? 0 : -1;
    if (n.getAttribute("tabindex") !== String(index)) n.tabIndex = index;
  }
}

/**
 * Draws the grid into `scroller`. A grid already there is patched, so what did
 * not change stays the same node. Keeps scroll position, tab stop and focus.
 */
export function renderGrid(scroller: HTMLElement, grid: Grid, view: View, stop: string | undefined): void {
  const { scrollTop, scrollLeft } = scroller;
  const active = document.activeElement;
  const focused = active !== null && scroller.contains(active) ? focusKey(active) : undefined;
  // The tab stop is set before patching, so an unchanged cell is not touched.
  const fresh = sheet(grid, view);
  setTabStop(fresh, stop);
  patchChildren(scroller, [fresh]);
  scroller.scrollTo(scrollLeft, scrollTop);
  // A focused node that was moved or replaced has lost focus.
  if (focused !== undefined && document.activeElement !== active) {
    const same = [...scroller.querySelectorAll<HTMLElement>("[data-action]")].find((n) => focusKey(n) === focused);
    same?.focus({ preventScroll: true });
  }
}
