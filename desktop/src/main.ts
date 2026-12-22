import "@fontsource/space-grotesk/600.css";
import "@fontsource/ubuntu-sans/400.css";
import "@fontsource/ubuntu-sans/500.css";
import "@fontsource/space-mono/400.css";
import "@fontsource/space-mono/700.css";
import "./tokens.css";
import "./app.css";
import { suit } from "./api";
import { buildGrid, filterGrid, type Grid, type LibraryJson, type ListRow, type Query } from "./grid";
import { renderGrid } from "./render";

const $ = <T extends Element>(selector: string): T => document.querySelector<T>(selector)!;

const scroller = $<HTMLElement>("#grid");
const search = $<HTMLInputElement>("#q");
const hideUnused = $<HTMLInputElement>("#hide");
const kindSelect = $<HTMLSelectElement>("#kind");
const kindButtons = [...document.querySelectorAll<HTMLButtonElement>("#kinds button")];
const errorArea = $<HTMLElement>("#error");
const counts = $<HTMLElement>("#counts");

const query: Query = { text: "", kind: "all", hideUnused: false };
let grid: Grid | undefined;

function draw(): void {
  if (grid === undefined) return;
  const rows = grid.groups.reduce((sum, g) => sum + g.rows.filter((r) => !r.available).length, 0);
  const suits = grid.columns.length;
  counts.textContent = `library ${rows} · ${suits} ${suits === 1 ? "suit" : "suits"}`;
  const empty = grid.groups.length === 0 ? "The library is empty. Add to it with: suit import <path>" : "No items match.";
  renderGrid(scroller, filterGrid(grid, query), empty);
}

function showError(message: string): void {
  errorArea.textContent = message;
  errorArea.title = message;
}

async function load(): Promise<void> {
  try {
    const [library, list] = await Promise.all([suit(["library"]), suit(["list"])]);
    grid = buildGrid(library as LibraryJson, (list as { suits: ListRow[] }).suits);
    showError("");
    draw();
  } catch (e) {
    showError(e instanceof Error ? e.message : String(e));
    if (grid === undefined) scroller.textContent = "Could not load the library.";
  }
}

function setKind(kind: string): void {
  query.kind = kind;
  kindSelect.value = kind;
  for (const button of kindButtons) button.setAttribute("aria-pressed", String(button.value === kind));
  draw();
}

search.addEventListener("input", () => {
  query.text = search.value;
  draw();
});
hideUnused.addEventListener("change", () => {
  query.hideUnused = hideUnused.checked;
  draw();
});
kindSelect.addEventListener("change", () => setKind(kindSelect.value));
for (const button of kindButtons) button.addEventListener("click", () => setKind(button.value));

await load();
