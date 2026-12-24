/**
 * What the panel shows about an item: the answer of `suit info`, and the notes.
 * Every string in that answer is untrusted and reaches the page as text only.
 */

import { type Kind } from "./grid";
import { icon } from "./icons";
import { markdown } from "./markdown";
import { type OpenContent, type PanelHost, type PanelView } from "./panel";
import { el, KIND_WORDS } from "./render";

/** `suit info <kind:name> --json`, as far as the panel reads it. */
export interface InfoJson {
  state: "ok";
  kind: Kind;
  name: string;
  /** "suits": a server only suits have. */
  where: "library" | "available" | "suits";
  description?: string;
  files: { path: string; size: number }[];
  moreFiles: number;
  text?: { path: string; content: string; truncated: boolean };
  /** `from`: the parent the item is inherited from. */
  suits: { name: string; from?: string }[];
  notes: string;
  mcp?: {
    transport: string;
    command?: string;
    args?: string[];
    cwd?: string;
    url?: string;
    envNames: string[];
    headerNames: string[];
    differsIn: string[];
  };
}

export interface ItemDeps {
  /** `suit info`, in turn with the writes, so it is never older than one. */
  read(ref: string): Promise<InfoJson>;
  /** `false`: it failed, and the status bar says why. */
  remove(ref: string): Promise<boolean>;
  confirmRemove(word: string, name: string): Promise<boolean>;
  openLink(url: string): void;
}

/** How long after the last key a note is written. */
const SAVE_AFTER_MS = 1000;

/** Characters that reorder a line are spelled out where a command or address is shown. */
const plain = (s: string): string => s.replace(/[\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
const word = (s: string): string => plain(/^[^\s"'\\]+$/.test(s) ? s : JSON.stringify(s));

const size = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function block(key: string, title: string, children: (Node | string)[], action?: Node): HTMLElement {
  const head = el("div", { class: "section-head" }, el("h3", {}, title), ...(action === undefined ? [] : [action]));
  return el("section", { class: "block", "data-key": key }, head, ...children);
}

/** What the grid shows of the item: when it changes, the answer is out of date. */
function cellsOf({ grid }: PanelView, kind: Kind, name: string): string {
  const row = grid.groups.flatMap((g) => g.rows).find((r) => r.kind === kind && r.name === name);
  return JSON.stringify(row ?? null);
}

export const itemContent =
  (deps: ItemDeps): OpenContent =>
  (host: PanelHost) => {
    const { kind, name } = host.selection as { type: "item"; kind: Kind; name: string };
    const ref = `${kind}:${name}`;
    const noteArgs = ["note", ref];
    let info: InfoJson | undefined;
    let text: (() => Node[]) | undefined;
    let failed: string | undefined;
    let seen: string | undefined;
    /** What was typed here; it outlives the draft, which goes once it is written. */
    let typed: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let notSaved = false;
    let deleting = false;

    function load(): void {
      deps.read(ref).then(
        (answer) => {
          if (!host.wanted()) return;
          info = answer;
          failed = undefined;
          text = answer.text === undefined ? undefined : markdown(answer.text.content);
          host.redraw();
        },
        (e: unknown) => {
          if (!host.wanted()) return;
          failed = e instanceof Error ? e.message : String(e);
          host.redraw();
        },
      );
    }

    /** Ticking changes who has the item. */
    function follow(view: PanelView): void {
      const now = cellsOf(view, kind, name);
      if (seen !== undefined && seen !== now) load();
      seen = now;
    }

    async function save(): Promise<boolean> {
      clearTimeout(timer);
      if (host.drafts.draft(noteArgs) === undefined) return true;
      const ok = await host.drafts.save(noteArgs);
      notSaved = !ok;
      host.redraw();
      return ok;
    }

    async function remove(): Promise<void> {
      if (deleting || !(await deps.confirmRemove(KIND_WORDS[kind], name))) return;
      deleting = true;
      host.redraw();
      // The note stays in the library's notes, so it is written while the item is there.
      if ((await save()) && (await deps.remove(ref))) {
        host.drafts.discard(noteArgs);
        typed = undefined;
        // A copy of the user's own may still be listed, as a new skill.
        if (host.wanted()) load();
      }
      deleting = false;
      host.redraw();
    }

    const heading = (): Node[] => (info?.description === undefined ? [] : [el("p", { class: "lead", "data-key": "lead" }, info.description)]);

    function connection(mcp: NonNullable<InfoJson["mcp"]>, more: boolean): Node[] {
      const stdio = mcp.url === undefined;
      const line = stdio ? [mcp.command ?? "", ...(mcp.args ?? [])].map(word).join(" ") : plain(mcp.url!);
      const names = [...mcp.envNames, ...mcp.headerNames];
      const settings =
        names.length === 0
          ? [el("p", { class: "dim" }, "None.")]
          : [
              el("p", { class: "dim" }, "Only setting names are shown. Values stay hidden."),
              ...names.map((n) => el("div", { class: "row" }, el("span", { class: "mono" }, plain(n)), el("span", { class: "source" }, icon("lock", 14), "Hidden"))),
            ];
      const nodes: Node[] = [block("command", stdio ? "Launch command" : "Server address", [el("code", { class: "box" }, line)])];
      if (more) nodes.push(block("transport", "Transport", [el("p", {}, mcp.transport)]));
      if (more && mcp.cwd !== undefined) nodes.push(block("cwd", "Runs in", [el("code", { class: "box" }, plain(mcp.cwd))]));
      nodes.push(block("settings", "Required settings", settings));
      if (mcp.differsIn.length > 0) {
        const where = mcp.differsIn.join(", ");
        const copy = mcp.differsIn.length === 1 ? `The copy in ${where} differs` : `The copies in ${where} differ`;
        nodes.push(block("differs", "Differs", [el("p", { class: "warned" }, `${copy} from the library’s.`)]));
      }
      return nodes;
    }

    function server(more: boolean): Node[] {
      const only = info!.where === "suits" ? [el("p", { class: "dim", "data-key": "only" }, "Not in the library yet: only suits have it.")] : [];
      return [...only, ...(info!.mcp === undefined ? [] : connection(info!.mcp, more))];
    }

    function content(): Node[] {
      if (info!.text === undefined) return [el("p", { class: "dim", "data-key": "none" }, "There is no text to show.")];
      const nodes: Node[] = [
        el("p", { class: "file-top", "data-key": "file" }, icon("doc", 16), info!.text.path),
        el("article", { class: "md", "data-key": "text" }, ...text!()),
      ];
      if (info!.text.truncated) nodes.push(el("p", { class: "dim", "data-key": "cut" }, "Shortened: only the first 256 KiB is shown."));
      return nodes;
    }

    function files(): Node[] {
      const { files: list, moreFiles } = info!;
      if (list.length === 0) return [];
      const rows = list.map((f) =>
        el("li", { class: f.path === info!.text?.path ? "row current" : "row" }, el("span", { class: "mono" }, f.path), el("span", { class: "source" }, size(f.size))),
      );
      const more = moreFiles > 0 ? [el("p", { class: "dim" }, `And ${moreFiles} more.`)] : [];
      return [block("files", "Files", [el("ul", { class: "files" }, ...rows), ...more])];
    }

    function suits(view: PanelView): Node {
      const rows = info!.suits.map((s) => {
        const readOnly = view.grid.columns.find((c) => c.name === s.name)?.readOnly === true;
        const source = el("span", { class: "source" }, icon(s.from === undefined ? "check" : "inherit", 14), s.from === undefined ? "Direct" : `From ${s.from}`);
        if (readOnly) source.append(icon("lock", 13), el("span", { class: "sr" }, "read-only"));
        const open = el("button", { type: "button", class: "member", "data-action": "open-suit", "data-name": s.name }, s.name);
        return el("div", { class: "row", "data-key": s.name }, open, source);
      });
      return block("suits", `Suits (${rows.length})`, rows.length > 0 ? rows : [el("p", { class: "dim" }, "No suit has it.")]);
    }

    const noteText = (): string => host.drafts.draft(noteArgs) ?? typed ?? info?.notes ?? "";

    function noteField(): Node {
      const unsaved = notSaved && host.drafts.draft(noteArgs) !== undefined;
      return block("notes", "My notes", [
        // As child text: what is typed after stays, whatever a redraw puts here.
        el("textarea", { "data-note": true, rows: "8", "aria-label": "My notes", placeholder: "Add a note…" }, noteText()),
        el("p", { class: unsaved ? "warned" : "dim" }, unsaved ? "Not saved. Your text is kept here." : "Saved as you type."),
      ]);
    }

    function preview(): Node {
      const note = noteText();
      const edit = el("button", { type: "button", class: "link", "data-action": "edit-note" }, icon("edit", 14), note === "" ? "Add" : "Edit");
      return block("preview", "My notes", [el("p", { class: "note-text" }, note || "No notes yet.")], edit);
    }

    function danger(): Node {
      const held = info!.suits.map((s) => s.name).join(", ");
      const why =
        info!.where !== "library"
          ? "Not in the library, so there is nothing to delete."
          : held !== ""
            ? `Off while a suit has it: ${held}.`
            : undefined;
      const button = el(
        "button",
        { type: "button", class: "delete", "data-action": "delete-item", "aria-disabled": why !== undefined || deleting ? "true" : undefined },
        icon("trash", 15),
        deleting ? "Deleting…" : "Delete from library",
      );
      return el("div", { class: "remove", "data-key": "remove" }, button, ...(why === undefined ? [] : [el("p", { class: "dim" }, why)]));
    }

    /** What stands in for everything while there is no answer. */
    function waiting(): Node[] | undefined {
      if (failed !== undefined) return [el("p", { class: "warned", "data-key": "failed" }, `Could not read this item. ${failed}`)];
      if (info === undefined) return [el("p", { class: "dim", "data-key": "loading" }, "Loading…")];
      return undefined;
    }

    function act(node: HTMLElement): void {
      const { action, href, name: suitName } = node.dataset;
      if (action === "open-link") deps.openLink(href!);
      else if (action === "open-suit") host.open({ type: "suit", name: suitName! });
      else if (action === "edit-note") {
        const panel = node.closest("#panel");
        host.showTab("Notes");
        panel?.querySelector("textarea")?.focus();
      } else if (action === "delete-item" && node.getAttribute("aria-disabled") !== "true") void remove();
    }

    load();

    return {
      tabs: () => ["Overview", kind === "mcp" ? "Connection" : "Content", "Notes"],
      lead: () => heading(),
      body(view) {
        follow(view);
        const stand = waiting();
        if (stand !== undefined) return stand;
        if (view.tab === "Notes") return [noteField()];
        if (view.tab === "Connection") return server(true);
        if (view.tab === "Content") return [...content(), ...files()];
        return [...(kind === "mcp" ? server(false) : []), suits(view), preview(), danger()];
      },
      fullPage(view) {
        follow(view);
        const title = el("div", { class: "headline", "data-key": "head" }, el("h2", {}, kind === "commands" ? `/${name}` : name), ...heading());
        const stand = waiting();
        const reader = el("div", { class: "reader", "data-key": "reader" }, title, ...(stand ?? (kind === "mcp" ? server(true) : content())));
        const context = stand === undefined ? [...files(), noteField(), suits(view), danger()] : [];
        return [el("div", { class: "split" }, reader, el("div", { class: "context", "data-key": "context" }, ...context))];
      },
      on(event) {
        const target = event.target as HTMLElement;
        if (target.dataset.note !== undefined) {
          if (event.type === "input") {
            typed = (target as HTMLTextAreaElement).value;
            notSaved = false;
            host.drafts.type(noteArgs, typed);
            clearTimeout(timer);
            timer = setTimeout(() => void save(), SAVE_AFTER_MS);
          } else if (event.type === "focusout") void save();
          return;
        }
        const node = target.closest<HTMLElement>("[data-action]");
        if (node === null) return;
        // A link is a span, so Enter is not a click on it.
        if (event.type === "click") act(node);
        else if (event.type === "keydown" && (event as KeyboardEvent).key === "Enter" && node.dataset.action === "open-link") {
          event.preventDefault();
          act(node);
        }
      },
      onLeave: () => void save(),
    };
  };
