/**
 * In-app dialogs and the header menu: the webview has no `prompt`, `confirm` or
 * `alert`. Names from the CLI only reach the page as text.
 */

import { type Column } from "./grid";
import { el } from "./render";
import { STATE_WORDS } from "./view";

/** Shows a modal and resolves to the value of the button that closed it, `""` for none. */
function modal(title: string, body: Node[], actions: HTMLButtonElement[], check?: () => boolean, dismiss = "Cancel"): Promise<string> {
  const cancel = el("button", { type: "button", class: "btn" }, dismiss);
  const form = el("form", { method: "dialog" }, el("h2", { id: "dt" }, title), ...body, el("div", { class: "acts" }, cancel, ...actions));
  const dialog = el("dialog", { "aria-labelledby": "dt" }, form);
  // Where nothing else asks for focus, the safe button gets it.
  if (form.querySelector("[autofocus]") === null) cancel.setAttribute("autofocus", "");
  cancel.addEventListener("click", () => dialog.close(""));
  form.addEventListener("submit", (event) => {
    if (check !== undefined && !check()) event.preventDefault();
  });
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue);
    });
    dialog.showModal();
  });
}

const submit = (label: string, value: string, kind = "primary"): HTMLButtonElement =>
  el("button", { type: "submit", class: `btn ${kind}`, value }, label);

/** A suit name, trimmed. The CLI judges it, except a leading "-", which it would read as a flag. */
export async function askName(title: string, action: string, initial = ""): Promise<string | undefined> {
  const input = el("input", { type: "text", "aria-label": "Suit name", autocomplete: "off", autocapitalize: "off", spellcheck: "false", autofocus: true });
  input.value = initial;
  const wrong = el("p", { class: "wrong", role: "alert" });
  const done = modal(title, [input, wrong], [submit(action, "ok")], () => {
    const name = input.value.trim();
    wrong.textContent = name.startsWith("-") ? "A name cannot start with “-”." : "";
    return name !== "" && !name.startsWith("-");
  });
  input.select();
  return (await done) === "ok" ? input.value.trim() : undefined;
}

/** `servers` are the mcp servers whose only definition is in this suit. */
export async function confirmDelete(name: string, servers: string[]): Promise<boolean> {
  const body = [el("p", {}, "This removes the suit only. The library is not touched.")];
  if (servers.length > 0) {
    const lost = `No other suit defines these MCP servers, so their settings are deleted with it and can't be restored from the app: ${servers.join(", ")}.`;
    body.push(el("p", {}, lost));
  }
  return (await modal(`Delete suit “${name}”?`, body, [submit("Delete", "ok", "danger")])) === "ok";
}

export async function confirmRemoveItem(word: string, name: string): Promise<boolean> {
  const text = "This deletes the library’s copy and can’t be undone from the app. If it is a link, only the link goes. Your note on it is kept.";
  return (await modal(`Delete “${name}” from the library?`, [el("p", {}, `${word}. ${text}`)], [submit("Delete from library", "ok", "danger")])) === "ok";
}

export async function confirmForget(target: string, server: string): Promise<boolean> {
  const text = el("p", {}, `No other suit defines ${server}. Its server settings in ${target} will be deleted and can't be restored from the app.`);
  return (await modal(`Delete the MCP server “${server}”?`, [text], [submit("Delete", "ok", "danger")])) === "ok";
}

export async function chooseDonor(target: string, server: string, donors: string[]): Promise<string | undefined> {
  const text = el("p", {}, `These suits define ${server}. Copy the entry into ${target} from:`);
  const choices = el("div", { class: "donors" }, ...donors.map((donor) => submit(donor, donor, "donor")));
  return (await modal(`Add MCP server “${server}”`, [text, choices], [])) || undefined;
}

export async function showDetails(column: Column, included: number): Promise<void> {
  const facts: [string, string][] = [
    ["Items", String(included)],
    ["Extends", column.parents.join(", ") || "nothing"],
    ["Came from", column.origin],
    ["Review", STATE_WORDS[column.state]],
    ["Editing", column.readOnly ? "read-only" : "allowed"],
  ];
  const list = el("dl", {}, ...facts.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, value)]));
  await modal(column.name, [list], [], undefined, "Close");
}

interface OpenMenu {
  suit: string | undefined;
  /** Moves the menu under a redrawn anchor. */
  reanchor(next: HTMLElement): void;
  close(refocus: boolean): void;
}

let open: OpenMenu | undefined;

/** After a redraw: the open menu follows its suit's new button, or closes if there is none to use. A menu of no suit stays. */
export function menuAfterRedraw(root: HTMLElement): void {
  if (open === undefined || open.suit === "") return;
  const next = [...root.querySelectorAll<HTMLButtonElement>(`[data-action="menu"]`)].find((b) => b.dataset.suit === open!.suit);
  if (next === undefined || next.disabled) open.close(false);
  else open.reanchor(next);
}

/** A small menu under `anchor`. A second click on the anchor closes it. */
export function openMenu(anchor: HTMLElement, items: { label: string; run: () => void }[]): void {
  const suit = anchor.dataset.suit;
  const was = open?.suit;
  open?.close(false);
  if (was !== undefined && was === suit) return;

  const buttons = items.map(({ label, run }) => {
    const button = el("button", { type: "button", role: "menuitem" }, label);
    button.addEventListener("click", () => {
      open?.close(false);
      run();
    });
    return button;
  });
  const menu = el("div", { class: "popup", role: "menu" }, ...buttons);
  document.body.append(menu);
  let at = anchor.getBoundingClientRect();
  const place = (): void => {
    at = anchor.getBoundingClientRect();
    menu.style.top = `${at.bottom + 4}px`;
    menu.style.left = `${Math.max(8, Math.min(at.left, window.innerWidth - menu.offsetWidth - 8))}px`;
  };
  place();

  menu.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      const now = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(now + step + buttons.length) % buttons.length]!.focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      open?.close(true);
    }
  });
  const outside = (event: Event): void => {
    const target = event.target as Element;
    if (!menu.contains(target) && target.closest?.(`[data-action="menu"]`) === null) open?.close(false);
  };
  // A redraw scrolls too; only a button that moved has left its menu behind.
  const moved = (): void => {
    const now = anchor.getBoundingClientRect();
    if (now.top !== at.top || now.left !== at.left) open?.close(false);
  };
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("scroll", moved, true);
  window.addEventListener("resize", moved);
  open = {
    suit,
    reanchor(next) {
      anchor = next;
      place();
    },
    close(refocus) {
      open = undefined;
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", moved, true);
      window.removeEventListener("resize", moved);
      menu.remove();
      if (refocus && anchor.isConnected) anchor.focus();
    },
  };
  buttons[0]!.focus();
}
