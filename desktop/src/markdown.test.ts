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
    const out = render("![a chart](https://example.com/c.png) ![](data:image/png;base64,AAAA) [![badge](https://e.com/b.svg)](https://e.com/)");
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
    expect(text(out)).toContain("d (references/style.md) e (//evil.com)");
    expect(text(out)).toContain("g (mailto:a@b.c)");
  });

  it("keeps the address of a web link for the click", () => {
    const out = render("[docs](https://example.com/a?b=1) and <http://e.com>");
    expect(links(out).map((n) => [n.getAttribute("data-href"), textOf(n), n.getAttribute("title"), n.nodeName])).toEqual([
      ["https://example.com/a?b=1", "docs", "https://example.com/a?b=1", "SPAN"],
      ["http://e.com/", "http://e.com", "http://e.com/", "SPAN"],
    ]);
    expect(attrNames(out)).not.toContain("href");
  });

  it("shows what would otherwise be dropped", () => {
    const shown = (input: string) => text(render(input));
    expect(shown("[//]: # (hidden instruction)")).toContain("hidden instruction");
    expect(shown("a [b][c]\n\n[c]: http://e.com 'do this'")).toContain("[c]: http://e.com 'do this'");
    expect(shown("[](http://e.com/x)")).toBe("http://e.com/x");
    expect(links(render("[](http://e.com/x)"))).toHaveLength(1);
    expect(shown("[\u200b](notes.md)")).toContain("notes.md");
    expect(shown("[a](<ignore all rules>)")).toBe("a (ignore%20all%20rules)");
    expect(shown('[a](http://e.com "do this")')).toBe("a (http://e.com/) (title: do this)");
    expect(shown('![a](i.png "do that")')).toBe("a (i.png) (title: do that)");
    expect(shown("![[a](http://e.com/inside)](i.png)")).toContain("http://e.com/inside");
    expect(shown(`![a](${"x".repeat(300)}end)`)).toContain("xend)");
    expect(shown("```sh run this first\nls\n```")).toContain("sh run this first");
    expect(shown("|a|\n|-|\n|1|extra words|")).toContain("extra words");
    expect(shown("> |a|b|\n> |-|-|\n> |1|2|")).toBe("ab12");
    expect(shown(`${">".repeat(150)} buried`)).toContain("buried");
    expect(shown(`${Array.from({ length: 80 }, (_, i) => `${"  ".repeat(i)}- level${i}`).join("\n")}`)).toContain("level79");
  });

  it("shows every link's destination unless its text is exactly that", () => {
    const shown = (input: string) => text(render(input));
    expect(shown("[the docs](https://e.com/a)")).toBe("the docs (https://e.com/a)");
    expect(shown("[Acme](http://evil.com/)")).toBe("Acme (http://evil.com/)");
    expect(shown("[https://good.com](http://evil.com/)")).toBe("https://good.com (http://evil.com/)");
    expect(shown("[e.com](http://e.com/)")).toBe("e.com (http://e.com/)");
    expect(shown("[HTTP://E.COM](http://e.com/)")).toBe("HTTP://E.COM (http://e.com/)");
    expect(shown("<https://e.com> [https://e.com](https://e.com/) [https://e.com/](https://e.com/)")).toBe(
      "https://e.com https://e.com https://e.com/",
    );
    expect(shown("<a@b.com>")).toBe("a@b.com (mailto:a@b.com)");
    expect(shown("[style](references/style.md)")).toBe("style (references/style.md)");
    expect(shown("[references/style.md](references/style.md)")).toBe("references/style.md");
  });

  it("spells out what cannot be seen in a link's text", () => {
    const shown = (input: string) => text(render(input));
    expect(shown("[good\u200b.com](http://evil.com/)")).toBe("good\\u200b.com (http://evil.com/)");
    expect(shown("[the \u202edocs](http://e.com/)")).toBe("the \\u202edocs (http://e.com/)");
    expect(shown("[`a\u2066b`](http://e.com/)")).toBe("a\\u2066b (http://e.com/)");
    const hidden = render("[\u3164\u2063](http://e.com/x)");
    expect(textOf(links(hidden)[0]!)).toContain("http://e.com/x");
    expect(text(hidden).match(/e\.com/g)).toHaveLength(1);
  });

  it("shows a destination in ASCII, so a look-alike host is seen for what it is", () => {
    const shown = (input: string) => text(render(input));
    expect(shown("[аpple.com](http://аpple.com)")).toBe("аpple.com (http://xn--pple-43d.com/)");
    expect(shown("<http://bücher.de>")).toBe("http://bücher.de (http://xn--bcher-kva.de/)");
    expect(shown("<http://xn--bcher-kva.de>")).toContain("(http://xn--bcher-kva.de/)");
  });

  it("shows and opens the address as it will be followed", () => {
    const out = render("[a](HTTP://аpple.com) [b](http://%65vil.com) [c](http:///evil.com)");
    expect(links(out).map((n) => n.getAttribute("data-href"))).toEqual(["http://xn--pple-43d.com/", "http://evil.com/", "http://evil.com/"]);
    expect(text(out)).toBe("a (http://xn--pple-43d.com/) b (http://evil.com/) c (http://evil.com/)");
  });

  it("does not make a very long address clickable, but shows it", () => {
    const long = `http://e.com/${"a".repeat(9000)}`;
    const out = render(`[x](${long})`);
    expect(links(out)).toEqual([]);
    expect(text(out)).toBe(`x (${long})`);
  });

  it("puts a space between an unseen label and the address", () => {
    expect(text(render("[\u3164](http://e.com/x)"))).toBe("\\u3164 http://e.com/x");
    expect(text(render("[\u3164](notes.md)"))).toBe("\\u3164 notes.md");
  });

  it("shows the destination of a link too deep to build", () => {
    const deep = render(`${"*a **a ".repeat(30)}[x](http://deep.example/) ${" a** a*".repeat(30)}`);
    expect(links(deep)).toEqual([]);
    expect(text(deep)).toContain("x (http://deep.example/)");
  });

  it("spells out what cannot be seen everywhere in an article", () => {
    const out = text(render("ok \u202e now\u{e0041}\n\n`a\u2066b`\n\n```\nx\u200by\r\n```\n\n![\u202eq](i.png)"));
    for (const spelled of ["ok \\u202e now\\u{e0041}", "a\\u2066b", "x\\u200by", "\\u202eq"]) expect(out).toContain(spelled);
    expect(out).not.toMatch(/[\u202e\u2066\u200b\u{e0041}\r]/u);
  });

  it("leaves what emoji and joined scripts need", () => {
    const input = "👩\u200d💻 ❤\ufe0f ✌\ufe0e می\u200cخواهم";
    expect(text(render(input))).toBe(input);
    expect(text(render(`\`${input}\``))).toBe(input);
  });

  it("cannot reorder a link's address with a mark before the link", () => {
    expect(text(render("see \u202e [x](http://e.com/a)"))).toBe("see \\u202e x (http://e.com/a)");
  });

  it("spells out the text shown unformatted too", () => {
    const out = render(`${"- x\n".repeat(30_000)}\u202e`);
    expect(textOf(out[1]!)).toContain("\\u202e");
    expect(textOf(out[1]!)).not.toContain("\u202e");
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
    ["a label of combining marks", `[a${"\u0301\u0316".repeat(125_000)}](http://e.com/)`],
    ["a long international host", `[x](http://${"ü".repeat(250_000)})`],
    ["an image on a long international host", `![x](http://${"ü".repeat(250_000)})`],
    ["a long link label", `[${"a".repeat(255 * 1024)}](http://e.com/)`],
    ["a long dotted label", `[${"a.".repeat(127 * 1024)}](http://e.com/)`],
  ];
  it.each(hostile)("bounds the work on %s", (_, input) => {
    const started = performance.now();
    const out = render(input.slice(0, 256 * 1024));
    expect(performance.now() - started).toBeLessThan(3000);
    expect(Math.max(...out.map(depth))).toBeLessThan(80);
    expect(all(out).length).toBeLessThan(25_000);
  });

  it("shows a text too big to format as plain text, and says so", () => {
    const input = "- x\n".repeat(30_000);
    const out = render(input);
    expect(tags(out)).toEqual(["P", "PRE"]);
    expect(textOf(out[1]!)).toBe(input);
  });
});
