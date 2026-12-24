/**
 * What the panel shows about an item: the answer of `suit info`, and the notes.
 * Every string in that answer is untrusted and reaches the page as text only.
 */

import { type Kind } from "./grid";
import { icon } from "./icons";
import { markdown, plain, readable } from "./markdown";
import { type OpenContent, type PanelHost, type PanelView } from "./panel";
import { el, KIND_WORDS } from "./render";
import { lastUsed, trend, type UsageItem, type UsageNow } from "./usage";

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
  /** What is counted now; a change redraws the panel. */
  usage(kind: Kind, name: string): UsageNow;
}

/** How long after the last key a note is written. */
const SAVE_AFTER_MS = 1000;

const word = (s: string): string => plain(/^[^\s"'\\]+$/.test(s) ? s : JSON.stringify(s));

const size = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function block(key: string, title: string, children: (Node | string)[], action?: Node): HTMLElement {
  const head = el("div", { class: "section-head" }, el("h3", {}, title), ...(action === undefined ? [] : [action]));
  return el("section", { class: "block", "data-key": key }, head, ...children);
}

const number = (n: number): string => n.toLocaleString("en-US");

/** One bar for each of the last 30 days, the busiest one full height. */
function chart(days: [string, number][], today: Date): SVGSVGElement {
  const uses = trend(days, today);
  const most = Math.max(1, ...uses);
  const make = (tag: string, attrs: Record<string, string | number>) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
    return node;
  };
  const svg = make("svg", {
    class: "chart",
    viewBox: "0 0 296 55",
    preserveAspectRatio: "none",
    role: "img",
    "aria-label": `Uses on each of the last 30 days, oldest first: ${uses.join(", ")}`,
  }) as SVGSVGElement;
  uses.forEach((n, i) => {
    const height = n === 0 ? 2 : Math.max(4, Math.round((n / most) * 52));
    svg.append(make("rect", { x: i * 10, y: 54 - height, width: 6, height, rx: 1.5, fill: "currentColor", opacity: n === 0 ? 0.24 : 0.92 }));
  });
  return svg;
}

function numbers(item: UsageItem): Node[] {
  const today = new Date();
  const stat = (value: string, label: string) => el("span", { "data-key": label }, el("strong", {}, value), label);
  const stats = [stat(number(item.uses), "Times used"), stat(lastUsed(item.lastUsed, today), "Last used")];
  if (item.outputTokens !== undefined) stats.push(stat(number(item.outputTokens), "Output tokens"));
  return [
    el("div", { class: "stats" }, ...stats),
    el("p", { class: "dim" }, `${number(item.usesInSuits)} of ${number(item.uses)} in suits`),
    chart(item.days, today),
    el("div", { class: "axis" }, el("span", {}, "30 days ago"), el("span", {}, "Today")),
  ];
}

function usageBlock(kind: Kind, now: () => UsageNow): HTMLElement {
  if (kind === "rules") return block("usage", "Usage", [el("p", { class: "dim" }, "Rules are always on; use is not recorded")]);
  const { item, counted, counting } = now();
  // While there is something to say about the count, a lack of uses proves nothing.
  const none = counting !== undefined ? undefined : counted ? "No uses found." : "Not counted yet.";
  const nodes: Node[] = item !== undefined ? numbers(item) : none === undefined ? [] : [el("p", {}, none)];
  if (counting !== undefined) nodes.unshift(el("p", { class: "dim counting", "data-key": "counting" }, counting));
  nodes.push(el("p", { class: "dim where" }, "Used under this name in any Claude Code session"), el("p", { class: "dim" }, "Claude Code only"));
  return block("usage", "Usage", nodes);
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
    let source: string | undefined;
    /** Counts the texts read, so that a redraw can leave an unchanged one alone. */
    let version = 0;
    /** The articles on the page, docked and full. */
    const live: Partial<Record<"docked" | "full", HTMLElement>> = {};
    let failed: string | undefined;
    let seen: string | undefined;
    /** What was typed here; it outlives the draft, which goes once it is written. */
    let typed: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deleting = false;

    function load(): void {
      deps.read(ref).then(
        (answer) => {
          if (!host.wanted()) return;
          info = answer;
          failed = undefined;
          if (answer.text?.content !== source) {
            source = answer.text?.content;
            text = source === undefined ? undefined : markdown(source);
            version++;
          }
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

    const heading = (): Node[] => (info?.description === undefined ? [] : [el("p", { class: "lead", "data-key": "lead" }, readable(info.description))]);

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

    /** Built in full only when it is new or its text has changed: it can be thousands of nodes. */
    function article(where: "docked" | "full"): HTMLElement {
      const attrs = { class: "md", "data-key": "text", "data-same": String(version) };
      const old = live[where];
      if (old?.isConnected && old.getAttribute("data-same") === attrs["data-same"]) return el("article", attrs);
      const node = el("article", attrs, ...text!());
      // One on the page stays there and takes over the new children.
      if (!old?.isConnected) live[where] = node;
      return node;
    }

    function content(where: "docked" | "full"): Node[] {
      if (info!.text === undefined) return [el("p", { class: "dim", "data-key": "none" }, "There is no text to show.")];
      const nodes: Node[] = [
        el("p", { class: "file-top", "data-key": "file" }, icon("doc", 16), plain(info!.text.path)),
        // Above the text, so it is seen before the end of a long one.
        el("p", { class: "dim", "data-key": "front" }, "Frontmatter, which can hold tools and hooks, is not shown here."),
        article(where),
      ];
      if (info!.text.truncated) nodes.push(el("p", { class: "dim", "data-key": "cut" }, "Shortened: only the first 256 KiB is shown."));
      return nodes;
    }

    function files(): Node[] {
      const { files: list, moreFiles } = info!;
      if (list.length === 0) return [];
      const rows = list.map((f) =>
        el("li", { class: f.path === info!.text?.path ? "row current" : "row" }, el("span", { class: "mono" }, plain(f.path)), el("span", { class: "source" }, size(f.size))),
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
      const unsaved = host.drafts.failed(noteArgs);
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

    const usage = (): Node => usageBlock(kind, () => deps.usage(kind, name));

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

    /** Why the last read failed; what an earlier one answered stays under it. */
    const warning = (): Node[] =>
      failed === undefined ? [] : [el("p", { class: "warned", "data-key": "failed" }, `Could not read this item. ${readable(failed)}`)];

    /** What stands in for everything while there is no answer: the panel's loading shape, or why. */
    function waiting(): Node[] | undefined {
      return info === undefined ? warning() : undefined;
    }

    function tabbed(tab: string | undefined, view: PanelView): Node[] {
      if (tab === "Notes") return [noteField()];
      if (tab === "Connection") return server(true);
      if (tab === "Content") return [...content("docked"), ...files()];
      // A server says what it starts before how often it was used.
      const first = kind === "mcp" ? [...server(false), suits(view), preview(), usage()] : [usage(), suits(view), preview()];
      return [...first, danger()];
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
      loading(view) {
        // Followed from the start: a tick made meanwhile is newer than the read on its way.
        follow(view);
        return info === undefined && failed === undefined;
      },
      tabs: () => ["Overview", kind === "mcp" ? "Connection" : "Content", "Notes"],
      lead: () => heading(),
      body(view) {
        follow(view);
        return waiting() ?? [...warning(), ...tabbed(view.tab, view)];
      },
      fullPage(view) {
        follow(view);
        const title = el("div", { class: "headline", "data-key": "head" }, el("h2", {}, kind === "commands" ? `/${name}` : name), ...heading());
        const stand = waiting();
        const reader = el("div", { class: "reader", "data-key": "reader" }, title, ...(stand ?? [...warning(), ...(kind === "mcp" ? server(true) : content("full"))]));
        const context = stand === undefined ? [...files(), noteField(), usage(), suits(view), danger()] : [];
        return [el("div", { class: "split" }, reader, el("div", { class: "context", "data-key": "context" }, ...context))];
      },
      on(event) {
        const target = event.target as HTMLElement;
        if (target.dataset.note !== undefined) {
          if (event.type === "input") {
            typed = (target as HTMLTextAreaElement).value;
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
