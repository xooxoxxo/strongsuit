/**
 * Skill text as page nodes. It comes from strangers, so `markdown-it` only
 * splits it into tokens (with HTML off): its `render()` is never used, every
 * node is built with `el()` from a fixed set of tags, and no attribute is copied
 * from the text. Nothing built here can load anything: an image is its alt text
 * and address, and a web link is a span that is asked to open on a click.
 */

import MarkdownIt, { type Token } from "markdown-it";
import { el } from "./render";

// A reference definition that nothing uses would vanish, so definitions are left as the text they are.
const parser = new MarkdownIt({ html: false }).disable("reference");

/** More than this and the text is shown as it is: building it would freeze the window. */
const MAX_TOKENS = 20_000;
/**
 * `markdown-it` drops, without a word, what is nested past its own limit; a
 * text that deep is shown as it is.
 */
const MAX_LEVEL = 60;
/** Elements inside one another. Emphasis alone can nest without limit. */
const MAX_DEPTH = 40;

type Tag = "p" | "h3" | "h4" | "h5" | "h6" | "ul" | "ol" | "li" | "blockquote" | "em" | "strong" | "s" | "table" | "thead" | "tbody" | "tr" | "th" | "td";

/** The panel's own heading is an `h2`, so the text's start below it. */
const TAGS: Record<string, Tag> = {
  h1: "h3", h2: "h4", h3: "h5", h4: "h6", h5: "h6", h6: "h6",
  p: "p", ul: "ul", ol: "ol", li: "li", blockquote: "blockquote",
  em: "em", strong: "strong", s: "s",
  table: "table", thead: "thead", tbody: "tbody", tr: "tr", th: "th", td: "td",
};

/** Longer than this and an address is not looked into: parsing one can take seconds. */
const MAX_ADDRESS = 8 * 1024;

/**
 * The address a web link opens, as it will be followed (punycode host, escapes
 * in the host read); `undefined` for anything that is not to be opened.
 */
function webAddress(to: string): string | undefined {
  if (to.length > MAX_ADDRESS || !/^https?:\/\//i.test(to) || !URL.canParse(to)) return undefined;
  return new URL(to).href;
}

/** Not to be seen, or reordering what is around it. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const spelled = (c: string): string => {
  const code = c.codePointAt(0)!.toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
};

/** Characters that cannot be seen, or that reorder a line, are spelled out. */
export const plain = (s: string): string => s.replace(HIDDEN, spelled);
/** The same for running text, whose line breaks and tabs stay. */
export const plainText = (s: string): string => s.replace(HIDDEN, (c) => (c === "\n" || c === "\t" ? c : spelled(c)));

/**
 * For text to be read, such as an article: as `plainText`, but the joiners and
 * variation selectors that emoji and joined scripts need stay.
 */
export const readable = (s: string): string =>
  s.replace(/\r\n?/g, "\n").replace(HIDDEN, (c) => ("\n\t\u200c\u200d\ufe0e\ufe0f".includes(c) ? c : spelled(c)));

/** Nothing in it that a reader would see. */
const unseen = (label: string): boolean => label.replace(HIDDEN, "").trim() === "";
/** The address after a label that is there, seen or not. */
const after = (label: string, address: string): string => (label === "" ? address : ` ${address}`);

/** An address as written, not percent-encoded. */
const written = (address: string): string => plain(parser.normalizeLinkText(address));
const titled = (token: Token): string => (token.attrGet("title") ? ` (title: ${plain(token.attrGet("title")!)})` : "");

function image(token: Token): string {
  // The source of the alt text, so that an address inside it is shown too.
  const alt = token.content;
  const address = written(token.attrGet("src") ?? "");
  return (alt === "" ? `(image: ${address})` : `${alt} (${address})`) + titled(token);
}

/**
 * What follows a link's text: where it goes, unless the text is exactly that.
 * No guessing at which texts mislead. `opens`: the address of the link that was
 * built, `undefined` when there is none to click.
 */
function afterLink(link: Token, label: string, opens: string | undefined): string {
  const to = opens ?? link.attrGet("href") ?? "";
  const bare = (s: string) => s.replace(/\/$/, "");
  let added = "";
  // A built link with no text of its own already shows the address as its text.
  if (to !== "" && bare(label) !== bare(to) && !(opens !== undefined && unseen(label))) {
    added = unseen(label) ? after(label, plain(to)) : ` (${plain(to)})`;
  }
  return added + titled(link);
}

function build(tokens: Token[]): Node[] {
  const root = el("div");
  // Where the next node goes; an opening token pushes one entry and its closing one pops it.
  const open: HTMLElement[] = [root];
  const top = () => open[open.length - 1]!;
  const add = (...nodes: (Node | string)[]) => top().append(...nodes);
  const enter = (node: HTMLElement | undefined) => {
    if (node === undefined || open.length > MAX_DEPTH) return void open.push(top());
    add(node);
    open.push(node);
  };
  // The links that are open, each with the text seen in it so far.
  const links: { token: Token; label: string; opens: string | undefined }[] = [];
  const say = (text: string) => {
    add(readable(text));
    for (const link of links) link.label += text;
  };
  const one = (token: Token): void => {
    if (token.type === "link_open") {
      const to = webAddress(token.attrGet("href") ?? "");
      const span = to === undefined ? undefined : el("span", { class: "md-link", role: "link", tabindex: "0", "data-action": "open-link", "data-href": to, title: plain(to) });
      enter(span);
      // Too deep to build, and there is nothing to click.
      links.push({ token, label: "", opens: span !== undefined && top() === span ? to : undefined });
    } else if (token.type === "link_close") {
      const { token: link, label, opens } = links.pop()!;
      // With no text to click, a web link shows its address instead.
      if (opens !== undefined && unseen(label)) add(after(label, plain(opens)));
      open.pop();
      const added = afterLink(link, label, opens);
      if (added !== "") add(added);
    } else if (token.nesting === 1) {
      const tag = token.hidden ? undefined : TAGS[token.tag];
      const node = tag === undefined ? undefined : el(tag);
      const start = token.attrGet("start");
      if (tag === "ol" && start !== null) node!.setAttribute("start", String(Number(start)));
      if (tag === "table" && open.length <= MAX_DEPTH) {
        // Wide tables scroll by themselves.
        add(el("div", { class: "md-table" }, node!));
        open.push(node!);
      } else enter(node);
    } else if (token.nesting === -1) open.pop();
    else if (token.type === "fence" || token.type === "code_block") {
      const info = token.info.trim();
      if (info !== "") add(el("div", { class: "md-info" }, plain(info)));
      add(el("pre", {}, el("code", {}, readable(token.content))));
    } else if (token.type === "code_inline") {
      add(el("code", {}, readable(token.content)));
      for (const link of links) link.label += token.content;
    } else if (token.type === "softbreak") say("\n");
    else if (token.type === "hardbreak") add(el("br"));
    else if (token.type === "hr") add(el("hr"));
    else if (token.type === "image") say(image(token));
    else if (token.content !== "") say(token.content);
  };
  for (const token of tokens) {
    if (token.type === "inline") for (const child of token.children ?? []) one(child);
    else one(token);
  }
  return [...root.childNodes];
}

/**
 * A table row with more cells than the head has loses them in `markdown-it`;
 * they are put back into its last cell.
 */
function keepCells(tokens: Token[], source: string): void {
  const lines = source.split(/\r\n?|\n/);
  let columns = 0;
  let line: number | undefined;
  let last: Token | undefined;
  for (const token of tokens) {
    if (token.type === "table_open") columns = 0;
    else if (token.type === "th_open") columns++;
    else if (token.type === "tr_open") line = token.map?.[0];
    else if (token.type === "inline") last = token;
    else if (token.type === "tr_close" && line !== undefined && last?.children) {
      // Without what a quote or a list item puts before the row.
      const row = (lines[line] ?? "").replace(/^[\s>]*(?:(?:[-+*]|\d+[.)])\s+)?/, "").trim();
      const cells = row.split(/(?<!\\)\|/);
      if (cells[0] === "") cells.shift();
      if (cells[cells.length - 1] === "") cells.pop();
      const extra = cells.slice(columns).join(" | ").trim();
      if (extra !== "") {
        const text = new (last.constructor as typeof Token)("text", "", 0);
        text.content = ` | ${extra}`;
        last.children.push(text);
      }
    }
  }
}

/** Parses once; each call of the answer builds fresh nodes. */
export function markdown(text: string): () => Node[] {
  let tokens: Token[] | undefined;
  try {
    tokens = parser.parse(text, {});
    if (tokens.reduce((sum, t) => sum + 1 + (t.children?.length ?? 0), 0) > MAX_TOKENS || tokens.some((t) => t.level >= MAX_LEVEL)) tokens = undefined;
    else keepCells(tokens, text);
  } catch {
    tokens = undefined;
  }
  return () =>
    tokens === undefined
      ? [el("p", { class: "dim" }, "Too large or too deeply nested to format, so it is shown as plain text."), el("pre", {}, readable(text))]
      : build(tokens);
}

export const renderMarkdown = (text: string): Node[] => markdown(text)();
