/**
 * In-app dialogs and the header menu: the webview has no `prompt`, `confirm` or
 * `alert`. Names from the CLI only reach the page as text.
 */

import { el } from "./render";

/** Shows a modal and resolves to the value of the button that closed it, `""` for none. */
function modal(title: string, body: Node[], actions: HTMLButtonElement[], check?: () => boolean): Promise<string> {
  const cancel = el("button", { type: "button", class: "btn" }, "Cancel");
  const form = el("form", { method: "dialog" }, el("h2", { id: "dt" }, title), ...body, el("div", { class: "acts" }, cancel, ...actions));
  const dialog = el("dialog", { "aria-labelledby": "dt" }, form);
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

export async function confirmDelete(name: string): Promise<boolean> {
  const text = el("p", {}, "This removes the suit only. The library is not touched.");
  return (await modal(`Delete suit “${name}”?`, [text], [submit("Delete", "ok", "danger")])) === "ok";
}

export async function chooseDonor(target: string, server: string, donors: string[]): Promise<string | undefined> {
  const text = el("p", {}, `These suits define ${server}. Copy the entry into ${target} from:`);
  const choices = el("div", { class: "donors" }, ...donors.map((donor) => submit(donor, donor, "donor")));
  return (await modal(`Add MCP server “${server}”`, [text, choices], [])) || undefined;
}

let closeOpenMenu: ((refocus: boolean) => void) | undefined;

export function closeMenu(refocus = false): void {
  closeOpenMenu?.(refocus);
}

/** A small menu under `anchor`. A second click on the anchor closes it. */
export function openMenu(anchor: HTMLElement, items: { label: string; run: () => void }[]): void {
  const key = anchor.dataset.suit;
  const open = document.querySelector<HTMLElement>(".popup");
  closeMenu();
  if (open !== null && open.dataset.suit === key) return;

  const buttons = items.map(({ label, run }) => {
    const button = el("button", { type: "button", role: "menuitem" }, label);
    button.addEventListener("click", () => {
      closeMenu();
      run();
    });
    return button;
  });
  const menu = el("div", { class: "popup", role: "menu", "data-suit": key }, ...buttons);
  document.body.append(menu);
  const at = anchor.getBoundingClientRect();
  menu.style.top = `${at.bottom + 4}px`;
  menu.style.left = `${Math.max(8, Math.min(at.left, window.innerWidth - menu.offsetWidth - 8))}px`;

  menu.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      const now = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(now + step + buttons.length) % buttons.length]!.focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      closeMenu(true);
    }
  });
  const outside = (event: Event): void => {
    const target = event.target as Element;
    if (!menu.contains(target) && target.closest?.(`[data-action="menu"]`) === null) closeMenu();
  };
  const away = (): void => closeMenu();
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("scroll", away, true);
  window.addEventListener("resize", away);
  closeOpenMenu = (refocus) => {
    closeOpenMenu = undefined;
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("scroll", away, true);
    window.removeEventListener("resize", away);
    menu.remove();
    if (refocus && anchor.isConnected) anchor.focus();
  };
  buttons[0]!.focus();
}
