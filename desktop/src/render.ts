/**
 * Draws the grid. CLI strings (names, descriptions) only ever reach the page as
 * text nodes and attribute values, never as HTML.
 */

import { GROUP_TITLES, type Column, type Grid, type Row } from "./grid";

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

function header(column: Column): HTMLTableCellElement {
  const title = el("div", { class: "h" }, el("span", { class: "sn", title: column.name }, column.name));
  if (!column.readOnly) {
    title.append(
      el(
        "button",
        { type: "button", class: "menu", disabled: column.busy, "data-action": "menu", "data-suit": column.name, "aria-haspopup": "menu", "aria-label": `${column.name} menu` },
        "···",
      ),
    );
  }
  const from = column.parents.length > 0 ? `from ${column.parents.join(", ")}` : "";
  // A read-only suit that needs review shows both.
  const subs: [string, string][] = [];
  if (column.readOnly) subs.push(["⊘ read-only", "ro"]);
  if (column.needsReview) subs.push(["● needs review", "rv"]);
  if (subs.length === 0) subs.push([from, ""]);
  const all = [column.readOnly ? "read-only" : "", column.needsReview ? "needs review" : "", from].filter(Boolean).join(" · ");
  return el("th", { scope: "col", class: "s", title: all || undefined }, title, ...subs.map(([text, mark]) => el("div", { class: `sub ${mark}` }, text)));
}

function cell(row: Row, column: Column): HTMLTableCellElement {
  const state = row.cells[column.name] ?? "none";
  const parent = state === "inherited" ? row.inheritedFrom[column.name] : undefined;
  const hint = parent === undefined ? undefined : `from ${parent}; change it there`;
  const said = hint === undefined ? (state === "own" ? "included" : "not included") : `inherited ${hint}`;
  const button = el(
    "button",
    {
      type: "button",
      class: `cell ${state}`,
      "data-action": "cell",
      "data-suit": column.name,
      "data-kind": row.kind,
      "data-name": row.name,
      "data-state": state,
      "aria-label": `${column.name}: ${row.name} (${row.kind}), ${said}${column.readOnly ? ", read-only" : ""}`,
      "aria-pressed": state === "inherited" ? undefined : String(state === "own"),
      // Inherited stays focusable, so the hint naming the parent can be reached.
      "aria-disabled": state === "inherited" ? "true" : undefined,
      title: hint,
      disabled: column.readOnly || column.busy,
    },
    el("i", { "aria-hidden": "true" }),
  );
  // `title` shows on hover only; this shows on keyboard focus.
  if (hint !== undefined) button.append(el("span", { class: "hint", "aria-hidden": "true" }, hint));
  return el("td", { class: column.readOnly ? "ro" : undefined }, button);
}

function itemRow(row: Row, columns: Column[]): HTMLTableRowElement {
  const full = row.description === undefined ? row.name : `${row.name}: ${row.description}`;
  const name = el("th", { scope: "row", class: "name", title: full }, el("span", { class: "nm" }, row.name));
  if (row.description !== undefined) name.append(el("span", { class: "ds" }, row.description));
  return el("tr", { class: row.available ? "item new" : "item" }, name, ...columns.map((c) => cell(row, c)), el("td"));
}

function table(grid: Grid, empty: string): HTMLTableElement {
  const { columns } = grid;
  const cols = el(
    "colgroup",
    {},
    el("col", { class: "nc" }),
    ...columns.map(() => el("col", { class: "sc" })),
    el("col", { class: "pc" }),
  );
  const head = el(
    "thead",
    {},
    el(
      "tr",
      {},
      el("th", { scope: "col", class: "name" }, "Library"),
      ...columns.map(header),
      el("th", { class: "plus" }, el("button", { type: "button", class: "add", "data-action": "new", "aria-label": "New suit", title: "New suit" }, "+")),
    ),
  );
  const bodies = grid.groups.map((group) => {
    const number = String((GROUP_TITLES as readonly string[]).indexOf(group.title) + 1).padStart(2, "0");
    const label = el(
      "th",
      { scope: "rowgroup", class: "name" },
      el("span", { class: "no" }, `${number} //`),
      ` ${group.title} `,
      el("span", { class: "n" }, String(group.rows.length)),
    );
    return el(
      "tbody",
      {},
      el("tr", { class: "group" }, label, el("td", { colspan: String(columns.length + 1) })),
      ...group.rows.map((row) => itemRow(row, columns)),
    );
  });
  if (bodies.length === 0) {
    bodies.push(el("tbody", {}, el("tr", {}, el("th", { class: "name note" }, empty), el("td", { colspan: String(columns.length + 1) }))));
  }
  const node = el("table", {}, cols, head, ...bodies);
  node.style.setProperty("--suits", String(columns.length));
  return node;
}

const focusKey = (node: Element): string =>
  JSON.stringify(["data-action", "data-suit", "data-kind", "data-name"].map((a) => node.getAttribute(a)));

/** Replaces the table inside `scroller`, keeping its scroll position and the focused control. */
export function renderGrid(scroller: HTMLElement, grid: Grid, empty: string): void {
  const { scrollTop, scrollLeft } = scroller;
  const active = document.activeElement;
  const focused = active !== null && scroller.contains(active) ? focusKey(active) : undefined;
  scroller.replaceChildren(table(grid, empty));
  scroller.scrollTo(scrollLeft, scrollTop);
  if (focused !== undefined) {
    const same = [...scroller.querySelectorAll<HTMLElement>("[data-action]")].find((n) => focusKey(n) === focused);
    same?.focus({ preventScroll: true });
  }
}
