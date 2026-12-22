import "@fontsource/space-grotesk/600.css";
import "@fontsource/ubuntu-sans/400.css";
import "@fontsource/ubuntu-sans/500.css";
import "@fontsource/space-mono/400.css";
import "@fontsource/space-mono/700.css";
import "./tokens.css";
import "./app.css";
import { Ledger, StatusLine } from "./actions";
import { askName, chooseDonor, confirmDelete, confirmForget, menuAfterRedraw, openMenu } from "./dialogs";
import { filterGrid, type Kind, type Query } from "./grid";
import { renderGrid } from "./render";

const $ = <T extends Element>(selector: string): T => document.querySelector<T>(selector)!;

const scroller = $<HTMLElement>("#grid");
const search = $<HTMLInputElement>("#q");
const hideUnused = $<HTMLInputElement>("#hide");
const kindSelect = $<HTMLSelectElement>("#kind");
const kindButtons = [...document.querySelectorAll<HTMLButtonElement>("#kinds button")];
const statusArea = $<HTMLElement>("#status");
const counts = $<HTMLElement>("#counts");

const query: Query = { text: "", kind: "all", hideUnused: false };
let drawn: string | undefined;

const status = new StatusLine((kind, text) => {
  statusArea.className = kind;
  statusArea.textContent = text;
  statusArea.title = text;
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
});

function draw(): void {
  const grid = ledger.grid();
  if (grid === undefined) {
    scroller.textContent = "Could not load the library.";
    return;
  }
  const rows = grid.groups.reduce((sum, g) => sum + g.rows.filter((r) => !r.available).length, 0);
  const suits = grid.columns.length;
  counts.textContent = `library ${rows} · ${suits} ${suits === 1 ? "suit" : "suits"}`;
  const empty = grid.groups.length === 0 ? "The library is empty. Add to it with: suit import <path>" : "No items match.";
  const shown = filterGrid(grid, query);
  // A read that changed nothing leaves the table alone, so a click in progress is not lost.
  const next = JSON.stringify([shown, empty]);
  if (next === drawn) return;
  drawn = next;
  renderGrid(scroller, shown, empty);
  menuAfterRedraw(scroller);
}

/** Puts focus back on a header control after a dialog. */
function focusControl(action: "menu" | "new", name?: string): void {
  [...scroller.querySelectorAll<HTMLElement>(`[data-action="${action}"]`)].find((n) => n.dataset.suit === name)?.focus({ preventScroll: true });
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

scroller.addEventListener("click", (event) => {
  const button = (event.target as Element).closest<HTMLButtonElement>("button[data-action]");
  if (button === null) return;
  status.clear();
  // WebKit does not focus a button on click; the focused one is kept across re-renders.
  button.focus({ preventScroll: true });
  const { action, suit = "", kind, name = "" } = button.dataset;
  if (action === "cell") void ledger.click(suit, kind as Kind, name);
  else if (action === "new") void newSuit();
  else {
    openMenu(button, [
      { label: "Rename…", run: () => (status.clear(), void renameSuit(suit)) },
      { label: "Delete…", run: () => (status.clear(), void deleteSuit(suit)) },
    ]);
  }
});

window.addEventListener("focus", () => void ledger.reload());

function setKind(kind: string): void {
  status.clear();
  query.kind = kind;
  kindSelect.value = kind;
  for (const button of kindButtons) button.setAttribute("aria-pressed", String(button.value === kind));
  draw();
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
kindSelect.addEventListener("change", () => setKind(kindSelect.value));
for (const button of kindButtons) button.addEventListener("click", () => setKind(button.value));

await ledger.reload();
