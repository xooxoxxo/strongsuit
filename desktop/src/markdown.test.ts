import { describe, expect, it, vi } from "vitest";
import { fakeDocument, type FakeNode } from "./dom.fake";
import { renderMarkdown } from "./markdown";

vi.stubGlobal("document", fakeDocument);

const render = (text: string) => renderMarkdown(text) as unknown as FakeNode[];
const all = (nodes: FakeNode[]) => nodes.flatMap((n) => [n, ...n.all()]).filter((n) => n.nodeType === 1);
const textOf = (node: FakeNode): string => (node.nodeType === 3 ? node.data : node.childNodes.map(textOf).join(""));
const text = (nodes: FakeNode[]) => nodes.map(textOf).join("");
const tags = (nodes: FakeNode[]) => all(nodes).map((n) => n.nodeName);
const links = (nodes: FakeNode[]) => all(nodes).filter((n) => n.getAttribute("data-action") === "open-link");
const attrNames = (nodes: FakeNode[]) => new Set(all(nodes).flatMap((n) => n.getAttributeNames()));

describe("renderMarkdown", () => {
  it("shows the usual structures as elements", () => {
    const out = render("# Title\n\nSome *em*, **strong** and `code`.\n\n1. one\n2. two\n\n> quoted\n\n```sh\nls\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---");
    for (const tag of ["H3", "EM", "STRONG", "CODE", "OL", "LI", "BLOCKQUOTE", "PRE", "TABLE", "TH", "TD", "HR"]) expect(tags(out)).toContain(tag);
    // A tight list has no paragraphs of its own.
    expect(all(out).find((n) => n.nodeName === "LI")!.childNodes.map((n) => n.nodeName)).toEqual(["#text"]);
  });

  it("shows raw HTML as text", () => {
    const out = render('<script>alert(1)</script>\n\nhi <img src=x onerror=alert(1)> <iframe src="https://e.com"></iframe>');
    expect(tags(out)).toEqual(["P", "P"]);
    expect(text(out)).toContain("<script>alert(1)</script>");
    expect(text(out)).toContain('<img src=x onerror=alert(1)> <iframe src="https://e.com">');
  });

  it("shows an image as its alt text and address, and loads nothing", () => {
    const out = render("![a chart](https://example.com/c.png) ![](data:image/png;base64,AAAA) [![badge](https://e.com/b.svg)](https://e.com)");
    expect(tags(out)).not.toContain("IMG");
    expect(text(out)).toContain("a chart (https://example.com/c.png)");
    expect(text(out)).toContain("badge (https://e.com/b.svg)");
    for (const name of ["src", "href", "srcset", "style"]) expect(attrNames(out)).not.toContain(name);
  });

  it("makes only http and https links clickable", () => {
    const out = render(
      "[a](javascript:alert(1)) [b](file:///etc/passwd) [c](data:text/html,x) [d](references/style.md) [e](//evil.com) [f](vbscript:x) [g](mailto:a@b.c) <javascript:alert(2)>",
    );
    expect(links(out)).toEqual([]);
    expect(tags(out)).not.toContain("A");
    expect(text(out)).toContain("javascript:alert(1)");
    expect(text(out)).toContain("d e");
  });

  it("keeps the address of a web link for the click", () => {
    const out = render("[docs](https://example.com/a?b=1) and <http://e.com>");
    expect(links(out).map((n) => [n.getAttribute("data-href"), textOf(n), n.getAttribute("title"), n.nodeName])).toEqual([
      ["https://example.com/a?b=1", "docs", "https://example.com/a?b=1", "SPAN"],
      ["http://e.com", "http://e.com", "http://e.com", "SPAN"],
    ]);
    expect(attrNames(out)).not.toContain("href");
  });

  const depth = (node: FakeNode): number => 1 + Math.max(0, ...node.childNodes.map(depth));
  const hostile: [string, string][] = [
    ["quotes", ">".repeat(200_000)],
    ["lists", Array.from({ length: 600 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n")],
    ["emphasis", `${"*a **a ".repeat(3000)}b${" a** a*".repeat(3000)}`],
    ["brackets", "[".repeat(100_000) + "]".repeat(100_000)],
    ["links", "[a](".repeat(60_000)],
    ["stars", "*a_ ".repeat(60_000)],
    ["backticks", "`".repeat(100_000) + " a ``".repeat(20_000)],
    ["table", `${"|a".repeat(500)}|\n${"|-".repeat(500)}|\n${"|x|\n".repeat(5000)}`],
    ["many", "- x\n".repeat(60_000)],
  ];
  it.each(hostile)("bounds the work on %s", (_, input) => {
    const started = performance.now();
    const out = render(input.slice(0, 256 * 1024));
    expect(performance.now() - started).toBeLessThan(3000);
    expect(Math.max(...out.map(depth))).toBeLessThan(60);
    expect(all(out).length).toBeLessThan(25_000);
  });

  it("shows a text too big to format as plain text, and says so", () => {
    const input = "- x\n".repeat(30_000);
    const out = render(input);
    expect(tags(out)).toEqual(["P", "PRE"]);
    expect(textOf(out[1]!)).toBe(input);
  });
});
