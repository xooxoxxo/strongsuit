import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/600.css";
import "@fontsource/space-grotesk/700.css";
import "@fontsource/ubuntu-sans/400.css";
import "@fontsource/space-mono/400.css";
import "./tokens.css";
import "./app.css";
import { Ledger, StatusLine } from "./actions";
import { cancelJob, onJobDone, onJobProgress, onQuit, openLink, quit, setUnsaved, startJob, suit as run } from "./api";
import { askName, chooseDonor, chooseSettings, confirmDelete, confirmLeaveReview, confirmRemoveItem, menuAfterRedraw, openMenu } from "./dialogs";
import { filterGrid, type Grid, type Kind, type Query } from "./grid";
import { el, focusKey, renderGrid, setTabStop } from "./render";
import { type InfoJson, itemContent } from "./item-panel";
import { Panel } from "./panel";
import { itemOrder, type Selection, suitOrder } from "./panel-state";
import { ReviewScreen } from "./review";
import { type SessionsJson, suitContent } from "./suit-panel";
import { Usage } from "./usage";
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
const footer = $<HTMLElement>("footer");
const strip = $<HTMLElement>("#strip");
const aside = $<HTMLElement>("#panel");
const divider = $<HTMLElement>("#divider");
const reviewHost = $<HTMLElement>("#review");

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

/** The name in the grid that opens `at`, when it is drawn. */
function nameOf(at: Selection): HTMLElement | undefined {
  return [...scroller.querySelectorAll<HTMLElement>(`[data-action="${at.type}"]`)].find((n) =>
    at.type === "suit" ? n.dataset.suit === at.name : n.dataset.kind === at.kind && n.dataset.name === at.name,
  );
}

/** Focus on the name of `at`, or else on the grid's tab stop. */
function focusGrid(at?: Selection): void {
  const node = (at && nameOf(at)) ?? scroller.querySelector<HTMLElement>(`[data-nav][tabindex="0"]`) ?? newButton;
  node.focus({ preventScroll: true });
  node.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function openPanel(at: Selection): void {
  panel.open(at);
  hideTip();
  if (panel.covers) panel.focusBack();
}

/** A search shows its hits even in a group that was closed. */
function shownClosed(): Set<string> {
  return new Set(query.text.trim() === "" ? closed : []);
}

/** The arrows beside "Item" show while suit columns are out of view. */
function drawPan(): void {
  const pan = scroller.querySelector<HTMLElement>(".pan");
  if (pan === null) return;
  const most = scroller.scrollWidth - scroller.clientWidth;
  pan.hidden = most <= 0;
  const [left, right] = pan.querySelectorAll("button");
  left?.setAttribute("aria-disabled", String(scroller.scrollLeft <= 1));
  right?.setAttribute("aria-disabled", String(scroller.scrollLeft >= most - 1));
}

/** A dialog answered with more than a cancel is a user action too. */
async function answered<T>(dialog: Promise<T>): Promise<T> {
  const answer = await dialog;
  if (answer !== undefined && answer !== false) status.clear();
  return answer;
}

/** What a close or quit has to wait for: edits to write, and review answers to ask about. */
let queued = false;
let answering = false;
const holdQuit = (): void => void setUnsaved(queued || answering);

const ledger = new Ledger({
  changed: draw,
  status: (kind, text) => status.show(kind, text),
  chooseDonor: (...args) => answered(chooseDonor(...args)),
  chooseSettings: (...args) => answered(chooseSettings(...args)),
  unsaved: (any) => {
    queued = any;
    holdQuit();
  },
});

const usage = new Usage({
  // Not through the ledger: it must not wait for a write, or hold one up.
  saved: () => run(["usage"]),
  start: () => startJob(["usage", "--refresh"]),
  progress: onJobProgress,
  done: onJobDone,
  changed: () => panel.render(),
  now: () => Date.now(),
});

const openItem = itemContent({
  read: (ref) => ledger.read(["info", ref]) as Promise<InfoJson>,
  remove: (ref) => ledger.removeItem(ref),
  confirmRemove: (word, name) => answered(confirmRemoveItem(word, name)),
  openLink: (url) => {
    status.clear();
    openLink(url).catch((e: unknown) => status.show("error", String(e)));
  },
  usage: (kind, name) => usage.of(kind, name),
});

/** Where focus goes when the review screen is left. */
let reviewBack: (() => void) | undefined;

function showReview(open: boolean): void {
  document.body.classList.toggle("reviewing", open);
  reviewHost.hidden = !open;
  placeStatus();
}

const review = new ReviewScreen(reviewHost, {
  settled: () => ledger.idle(),
  start: (suit) => startJob(["review", suit, "--plan"]),
  progress: onJobProgress,
  done: onJobDone,
  cancel: cancelJob,
  send: (suit, input) => ledger.answerReview(suit, input),
  stateOf: (suit) => ledger.stateOf(suit),
  now: () => performance.now(),
  confirmLeave: () => answered(confirmLeaveReview()),
  answering: (any) => {
    if (any === answering) return;
    answering = any;
    holdQuit();
  },
  opened: () => showReview(true),
  closed: () => {
    showReview(false);
    draw();
    reviewBack?.();
  },
  sent: () => panel.refresh(),
});
for (const type of ["click", "keydown"]) reviewHost.addEventListener(type, (event) => review.on(event));

function openReview(suit: string, back?: () => void): void {
  const from = document.activeElement as HTMLElement | null;
  reviewBack =
    back ??
    (() => {
      if (from !== null && from !== document.body && from.isConnected) from.focus();
      else if (panel.covers) panel.focusBack();
      else focusGrid({ type: "suit", name: suit });
    });
  status.clear();
  hideTip();
  review.open(suit);
}

const openSuit = suitContent({
  sessions: (suit) => ledger.read(["sessions", "--suit", suit]) as Promise<SessionsJson>,
  openReview,
});

const panel = new Panel({
  aside,
  divider,
  content: (host) => (host.selection.type === "item" ? openItem(host) : openSuit(host)),
  drafts: ledger,
  renamedTo: (name) => ledger.renamedTo(name),
  order: (type) => {
    const grid = ledger.grid()!;
    if (type === "suit") return { shown: suitOrder(grid), all: suitOrder(grid) };
    const sorted = (g: Grid) => rowsByName(g, descending);
    const small = isSmall(countItems(grid));
    return {
      shown: itemOrder(sorted(filterGrid(grid, query)), shownClosed(), small),
      all: itemOrder(sorted(grid), new Set(), small),
    };
  },
  changed: () => {
    hideTip();
    draw();
  },
  acted: () => status.clear(),
  stepped: (to) => nameOf(to)?.scrollIntoView({ block: "nearest", inline: "nearest" }),
  leave: (from) => focusGrid(from),
});

/** How long "Saving…" shows before it offers to quit without waiting. */
const SLOW_SAVE_MS = 5000;

/** A close or quit that came while edits were unsaved: save them, then quit. */
async function saveAndQuit(): Promise<void> {
  if (saving || !(await review.mayClose()) || saving) return;
  panel.flush();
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

/** In the full page and in a review the footer is out of sight: what it must say moves to a strip below. */
function placeStatus(): void {
  const to = review.isOpen || panel.covers ? strip : footer;
  if (statusArea.parentElement === to) return;
  const before = to === footer ? footer.querySelector(".key") : null;
  to.insertBefore(statusArea, before);
  to.insertBefore(quitButton, before);
}

function draw(): void {
  const grid = ledger.grid();
  if (grid === undefined) return drawFailure();
  const inPanel = panel.holdsFocus();
  const gone = panel.sync(grid) === "closed";
  const filtered = filterGrid(grid, query);
  const total = countItems(grid);
  const shown = countItems(filtered);
  drawHeader(grid, total, shown);
  const view = {
    small: isSmall(total),
    closed: shownClosed(),
    picked: panel.selection,
    descending,
    empty: total === 0 ? ("library" as const) : shown === 0 ? ("matches" as const) : undefined,
  };
  const sorted = rowsByName(filtered, descending);
  // A read that changed nothing leaves the grid alone, so a click in progress is not lost.
  const next = JSON.stringify([sorted, view.small, [...view.closed], descending, view.empty, view.picked]);
  if (next !== drawn) {
    drawn = next;
    renderGrid(scroller, sorted, view, stop);
    tipAfterRedraw();
    menuAfterRedraw(scroller);
    // After the first grid, so the count never holds it up.
    usage.begin();
  }
  placeStatus();
  drawPan();
  review.render();
  if (gone && inPanel && !review.isOpen) focusGrid();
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
  // Saved under the old name first; an open panel then follows the new one.
  panel.flush({ type: "suit", name: from });
  const renamed = await ledger.rename(from, to);
  focusControl("menu", renamed ? to : from);
}

async function deleteSuit(name: string): Promise<void> {
  if (!(await answered(confirmDelete(name)))) return focusControl("menu", name);
  if (await ledger.remove(name)) focusControl("new");
  else focusControl("menu", name);
}

/** From a menu, which is gone: focus goes back to its button unless the panel covers it. */
function showSuit(name: string, back: () => void): void {
  openPanel({ type: "suit", name });
  if (!panel.covers) back();
}

function suitMenu(button: HTMLButtonElement, name: string): void {
  const column = ledger.grid()?.columns.find((c) => c.name === name);
  const items = [{ label: "Details…", run: () => showSuit(name, () => focusControl("menu", name)) }];
  // The only way back to what was left out of an approved suit, besides its panel.
  if (column !== undefined && column.state !== "unavailable") {
    items.push({ label: "Review…", run: () => openReview(name, () => focusControl("menu", name)) });
  }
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

/** An open tooltip stays while its owner does, and follows it if the redraw moved it. */
function tipAfterRedraw(): void {
  if (tipFor === undefined) return;
  if (tipFor.isConnected) showTip(tipFor);
  else hideTip();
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
scroller.addEventListener("scroll", () => {
  hideTip();
  drawPan();
});

// ---- input

scroller.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    // With a tooltip showing, Esc is spent on it.
    if (!tip.hidden) event.preventDefault();
    return hideTip();
  }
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
  // An open panel follows up and down the names.
  const { action, kind, name = "" } = next.dataset;
  if (panel.selection && to.row !== row && action === "item") openPanel({ type: "item", kind: kind as Kind, name });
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
  } else if (action === "item") openPanel({ type: "item", kind: kind as Kind, name });
  else if (action === "suit") openPanel({ type: "suit", name: suit });
  else if (action === "pan") {
    const column = scroller.querySelector<HTMLElement>(".col")?.offsetWidth ?? 100;
    scroller.scrollBy({ left: name === "left" ? -column : column });
  }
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
  const pending = grid === undefined ? undefined : reviewNotice(grid.columns);
  if (pending === undefined) return;
  openMenu(
    notice,
    pending.suits.map((s) => ({
      label: `${s.name}: ${s.why}`,
      // A suit that could not load has nothing to review: its panel says what there is.
      run: () =>
        grid!.columns.find((c) => c.name === s.name)?.state === "unavailable"
          ? showSuit(s.name, () => notice.focus())
          : openReview(s.name, () => (notice.hidden ? focusGrid({ type: "suit", name: s.name }) : notice.focus())),
    })),
  );
});

window.addEventListener("focus", () => {
  void ledger.reload();
  panel.refresh();
  usage.focus();
});

window.addEventListener("resize", () => {
  const before = scroller.contains(document.activeElement);
  panel.render();
  placeStatus();
  if (before && panel.covers) panel.focusBack();
  drawPan();
});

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
  // The review screen has the window: the grid and panel keys are not for it.
  if (review.isOpen) {
    review.escapeKey(event);
    return;
  }
  if (event.key === "Escape" && !event.defaultPrevented) {
    // A field, a dialog and the menu have their own use for it.
    const own = (event.target as Element).closest(`textarea, select, input:not([type="checkbox"]), dialog, [role="menu"]`);
    if (own === null) panel.escape();
    return;
  }
  if (panel.covers) return;
  const typing = (event.target as Element).closest("input, select, textarea, dialog") !== null;
  if (event.key !== "/" || typing || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  search.focus();
});

await onQuit(() => void saveAndQuit());
await ledger.reload();
