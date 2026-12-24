/**
 * Skill text as page nodes. It comes from strangers, so `markdown-it` only
 * splits it into tokens (with HTML off): its `render()` is never used, every
 * node is built with `el()` from a fixed set of tags, and no attribute is copied
 * from the text. Nothing built here can load anything: an image is its alt text
 * and address, and a web link is a span that is asked to open on a click.
 */

import MarkdownIt, { type Token } from "markdown-it";
import { el } from "./render";

const parser = new MarkdownIt({ html: false });

/** More than this and the text is shown as it is: building it would freeze the window. */
const MAX_TOKENS = 20_000;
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

const isWeb = (address: string): boolean => /^https?:\/\//i.test(address) && URL.canParse(address);

function image(token: Token): string {
  const alt = (token.children ?? []).map((child) => child.content).join("");
  const src = token.attrGet("src") ?? "";
  const address = src.length > 200 ? `${src.slice(0, 200)}…` : src;
  return alt === "" ? `(image: ${address})` : `${alt} (${address})`;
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
  const one = (token: Token): void => {
    if (token.type === "link_open") {
      const to = token.attrGet("href") ?? "";
      enter(isWeb(to) ? el("span", { class: "md-link", role: "link", tabindex: "0", "data-action": "open-link", "data-href": to, title: to }) : undefined);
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
    else if (token.type === "fence" || token.type === "code_block") add(el("pre", {}, el("code", {}, token.content)));
    else if (token.type === "code_inline") add(el("code", {}, token.content));
    else if (token.type === "softbreak") add("\n");
    else if (token.type === "hardbreak") add(el("br"));
    else if (token.type === "hr") add(el("hr"));
    else if (token.type === "image") add(image(token));
    else if (token.content !== "") add(token.content);
  };
  for (const token of tokens) {
    if (token.type === "inline") for (const child of token.children ?? []) one(child);
    else one(token);
  }
  return [...root.childNodes];
}

/** Parses once; each call of the answer builds fresh nodes. */
export function markdown(text: string): () => Node[] {
  let tokens: Token[] | undefined;
  try {
    tokens = parser.parse(text, {});
    if (tokens.reduce((sum, t) => sum + 1 + (t.children?.length ?? 0), 0) > MAX_TOKENS) tokens = undefined;
  } catch {
    tokens = undefined;
  }
  return () =>
    tokens === undefined
      ? [el("p", { class: "dim" }, "Too large to format, so it is shown as plain text."), el("pre", {}, text)]
      : build(tokens);
}

export const renderMarkdown = (text: string): Node[] => markdown(text)();
