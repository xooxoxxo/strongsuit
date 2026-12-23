import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/600.css";
import "@fontsource/space-grotesk/700.css";
import "@fontsource/ubuntu-sans/400.css";
import "@fontsource/space-mono/400.css";
import "./tokens.css";
import "./app.css";
import { Ledger, StatusLine } from "./actions";
import { onQuit, quit, setUnsaved } from "./api";
import { askName, chooseDonor, confirmDelete, confirmForget, menuAfterRedraw, openMenu, showDetails } from "./dialogs";
import { filterGrid, type Grid, type Kind, type Query } from "./grid";
import { el, focusKey, renderGrid, setTabStop } from "./render";
import { countItems, inheritedLabel, isSmall, move, placeTip, reviewNotice, rowsByName } from "./view";

const $ = <T extends Element>(selector: string): T => document.querySelector<T>(selector)!;

const scroller = $<HTMLElement>("#grid");
const search = $<HTMLInputElement>("#q");
const hideUnused = $<HTMLInputElement>("#hide");
const kindSelect = $<HTMLSelectElement>("#kind");
const statusArea = $<HTMLElement>("#status");
const count = $<HTMLElement>("#count");
const notice = $<HTMLButtonElement>("#notice");
const newButton = $<HTMLButtonElement>("#new");
const quitButton = $<HTMLButtonElement>("#quit");
const inheritedKey = $<HTMLElement>("#from");
const tip = $<HTMLElement>("#tip");

const query: Query = { text: "", kind: "all", hideUnused: false };
const closed = new Set<string>();
let descending: boolean | undefined;
let drawn: string | undefined;
let stop: string | undefined;
let failure = "";
/** A held quit is waiting for the writes. */
let saving = false;

const status = new StatusLine((kind, text) => {
  // Another action must not wipe "Saving…" or the way out.
  if (saving && kind === "") return;
  if (kind === "") quitButton.hidden = true;
  statusArea.className = kind;
  statusArea.textContent = text;
  statusArea.title = text;
  if (kind === "error") failure = text;
});

/** A dialog answered with more than a cancel is a user action too. */
async function answered<T>(dialog: Promise<T>): Promise<T> {
  const answer = await dialog;
  if (answer !== undefined && answer !== false) status.clear();
  return answer;
}

const ledger = new Ledger({
  changed: draw,
  status: (kind, text) => status.show(kind, text),
  chooseDonor: (...args) => answered(chooseDonor(...args)),
  confirmForget: (...args) => answered(confirmForget(...args)),
  unsaved: (any) => void setUnsaved(any),
});

/** How long "Saving…" shows before it offers to quit without waiting. */
const SLOW_SAVE_MS = 5000;

/** A close or quit that came while edits were unsaved: save them, then quit. */
async function saveAndQuit(): Promise<void> {
  if (saving) return;
  status.clear();
  status.show("note", "Saving…");
  saving = newButton.disabled = true;
  const slow = setTimeout(() => (quitButton.hidden = false), SLOW_SAVE_MS);
  const saved = await ledger.close();
  clearTimeout(slow);
  if (saved) return quit();
  // The error is in the status bar; the app stays until the next quit.
  saving = newButton.disabled = false;
  quitButton.hidden = false;
}
quitButton.addEventListener("click", () => void quit());

function drawFailure(): void {
  drawn = undefined;
  count.textContent = "";
  notice.hidden = true;
  const retry = el("button", { type: "button", class: "link", "data-action": "retry" }, "Try again");
  scroller.replaceChildren(el("div", { class: "note" }, el("p", {}, "Could not load the library."), el("p", { class: "why" }, failure), retry));
}

function drawHeader(grid: Grid, total: number, shown: number): void {
  const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;
  count.textContent = shown === total ? items(total) : `${shown} of ${items(total)}`;
  const review = reviewNotice(grid.columns);
  notice.hidden = review === undefined;
  notice.querySelector("span")!.textContent = review?.label ?? "";
  inheritedKey.textContent = inheritedLabel(grid);
}

function draw(): void {
  const grid = ledger.grid();
  if (grid === undefined) return drawFailure();
  const filtered = filterGrid(grid, query);
  const total = countItems(grid);
  const shown = countItems(filtered);
  drawHeader(grid, total, shown);
  const view = {
    small: isSmall(total),
    // A search shows its hits even in a group that was closed.
    closed: new Set(query.text.trim() === "" ? closed : []),
    descending,
    empty: total === 0 ? ("library" as const) : shown === 0 ? ("matches" as const) : undefined,
  };
  const sorted = rowsByName(filtered, descending);
  // A read that changed nothing leaves the grid alone, so a click in progress is not lost.
  const next = JSON.stringify([sorted, view.small, [...view.closed], descending, view.empty]);
  if (next === drawn) return;
  drawn = next;
  renderGrid(scroller, sorted, view, stop);
  tipAfterRedraw();
  menuAfterRedraw(scroller);
}

/** Puts focus back on a button after a dialog. */
function focusControl(action: "menu" | "new", name?: string): void {
  if (action === "new") return newButton.focus({ preventScroll: true });
  [...scroller.querySelectorAll<HTMLElement>(`[data-action="menu"]`)].find((n) => n.dataset.suit === name)?.focus();
}

async function newSuit(): Promise<void> {
  const name = await answered(askName("New suit", "Create"));
  if (name === undefined) return focusControl("new");
  if (await ledger.create(name)) focusControl("menu", name);
  else focusControl("new");
}

async function renameSuit(from: string): Promise<void> {
  const to = await answered(askName(`Rename suit “${from}”`, "Rename", from));
  if (to === undefined) return focusControl("menu", from);
  focusControl("menu", (await ledger.rename(from, to)) ? to : from);
}

async function deleteSuit(name: string): Promise<void> {
  if (!(await answered(confirmDelete(name, ledger.onlyIn(name))))) return focusControl("menu", name);
  if (await ledger.remove(name)) focusControl("new");
  else focusControl("menu", name);
}

async function details(name: string): Promise<void> {
  const grid = ledger.grid();
  const column = grid?.columns.find((c) => c.name === name);
  if (grid === undefined || column === undefined) return;
  const included = grid.groups.reduce((sum, g) => sum + g.rows.filter((r) => r.cells[name] !== "none").length, 0);
  await showDetails(column, included);
  focusControl("menu", name);
}

function suitMenu(button: HTMLButtonElement, name: string): void {
  const column = ledger.grid()?.columns.find((c) => c.name === name);
  const items = [{ label: "Details…", run: () => void details(name) }];
  if (column !== undefined && !column.readOnly) {
    items.push(
      { label: "Rename…", run: () => (status.clear(), void renameSuit(name)) },
      { label: "Delete…", run: () => (status.clear(), void deleteSuit(name)) },
    );
  }
  openMenu(button, items);
}

// ---- tooltip: descriptions and why a cell is locked, on hover, focus and click

let tipFor: Element | undefined;

function hideTip(): void {
  tipFor = undefined;
  tip.hidden = true;
}

/** An open tooltip stays while its owner does, with the owner's current words. */
function tipAfterRedraw(): void {
  if (tipFor === undefined) return;
  const words = tipFor.getAttribute("data-tip");
  if (!tipFor.isConnected || words === null) hideTip();
  else tip.textContent = words;
}

function showTip(target: Element | null): void {
  const owner = target?.closest<HTMLElement>("[data-tip]");
  if (owner == null) return hideTip();
  tipFor = owner;
  tip.textContent = owner.dataset.tip!;
  tip.hidden = false;
  // Measured from the corner: further right, a fixed box is squeezed narrower.
  tip.style.left = tip.style.top = "0";
  const at = placeTip(owner.getBoundingClientRect(), { width: tip.offsetWidth, height: tip.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
  tip.style.left = `${at.left}px`;
  tip.style.top = `${at.top}px`;
}

scroller.addEventListener("pointerover", (event) => showTip(event.target as Element));
scroller.addEventListener("pointerleave", () => {
  if (document.activeElement !== tipFor) hideTip();
});
scroller.addEventListener("focusin", (event) => {
  const target = event.target as HTMLElement;
  if (target.hasAttribute("data-nav")) {
    stop = focusKey(target);
    setTabStop(scroller, stop);
  }
  showTip(target);
});
scroller.addEventListener("focusout", hideTip);
scroller.addEventListener("scroll", hideTip);

// ---- input

scroller.addEventListener("keydown", (event) => {
  if (event.key === "Escape") return hideTip();
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const from = (event.target as Element).closest<HTMLElement>("[data-nav]");
  if (from === null) return;
  const lines = [...scroller.querySelectorAll<HTMLElement>("[data-row]")].map((line) => [...line.querySelectorAll<HTMLElement>("[data-nav]")]);
  const row = lines.findIndex((line) => line.includes(from));
  const to = move({ row, col: lines[row]!.indexOf(from) }, event.key, { rows: lines.length, cols: lines[row]!.length });
  if (to === undefined) return;
  event.preventDefault();
  const next = lines[to.row]![to.col]!;
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: "nearest", inline: "nearest" });
});

function onClick(event: Event): void {
  const button = (event.target as Element).closest<HTMLButtonElement>("button[data-action]");
  if (button === null) return;
  status.clear();
  // WebKit does not focus a button on click; the focused one is kept across re-renders.
  button.focus({ preventScroll: true });
  const { action, suit = "", kind, name = "" } = button.dataset;
  if (action === "cell") {
    showTip(button);
    void ledger.click(suit, kind as Kind, name);
  } else if (action === "item") showTip(button);
  else if (action === "new") void newSuit();
  else if (action === "menu") suitMenu(button, suit);
  else if (action === "retry") void ledger.reload();
  else if (action === "clear") clearFilters();
  // While searching every group is open, so there is nothing to fold.
  else if (action === "fold" && query.text.trim() === "") {
    if (!closed.delete(name)) closed.add(name);
    draw();
  } else if (action === "sort") {
    descending = descending === undefined ? false : descending ? undefined : true;
    draw();
  }
}
scroller.addEventListener("click", onClick);
newButton.addEventListener("click", onClick);

notice.addEventListener("click", () => {
  const grid = ledger.grid();
  const review = grid === undefined ? undefined : reviewNotice(grid.columns);
  if (review === undefined) return;
  openMenu(
    notice,
    review.suits.map((s) => ({ label: `${s.name}: ${s.why}`, run: () => void details(s.name) })),
  );
});

window.addEventListener("focus", () => void ledger.reload());

function clearFilters(): void {
  search.value = query.text = "";
  hideUnused.checked = query.hideUnused = false;
  kindSelect.value = query.kind = "all";
  draw();
  search.focus();
}

search.addEventListener("input", () => {
  status.clear();
  query.text = search.value;
  draw();
});
hideUnused.addEventListener("change", () => {
  status.clear();
  query.hideUnused = hideUnused.checked;
  draw();
});
kindSelect.addEventListener("change", () => {
  status.clear();
  query.kind = kindSelect.value;
  draw();
});

document.addEventListener("keydown", (event) => {
  const typing = (event.target as Element).closest("input, select, textarea, dialog") !== null;
  if (event.key !== "/" || typing || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  search.focus();
});

await onQuit(() => void saveAndQuit());
await ledger.reload();
