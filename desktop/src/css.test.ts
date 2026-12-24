/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import raw from "./app.css?raw";
import html from "../index.html?raw";

/** Every rule as its selector and declarations; the `@` wrappers are dropped. */
const rules = [...raw.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector!.trim(),
  declarations: body!
    .split(";")
    .map((d) => d.trim())
    .filter((d) => d !== "")
    .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()] as const),
}));

const found = (test: (selector: string, name: string, value: string) => boolean): string[] =>
  rules.flatMap((r) => r.declarations.filter(([n, v]) => test(r.selector, n, v)).map(([n, v]) => `${r.selector} { ${n}: ${v} }`));

describe("app.css", () => {
  it("is read", () => expect(rules.length).toBeGreaterThan(100));

  it("has no coloured stripe down a side", () => {
    // A side border may only be a 1px neutral divider, and an inset shadow may only go up or down.
    expect(found((_, n, v) => /^border-(left|right|inline)/.test(n) && !/^(none|0|1px solid var\(--(rule|line|soft)\))$/.test(v))).toEqual([]);
    expect(found((_, n, v) => n === "box-shadow" && v.split(",").some((s) => !/^\s*inset 0 /.test(s)))).toEqual([]);
  });

  it("moves nothing but the library's width when the panel opens", () => {
    const docked = (s: string) => s.includes(".docked");
    expect(found((s, n) => docked(s) && (n === "--side" || n === "--first"))).toEqual([]);
    // Nothing that places or sizes the header, the title row or the footer's edges.
    expect(found((s, n) => docked(s) && /(header|\.tools|h1|\.brand|footer)$/.test(s) && /^(height|min-height|padding.*|margin.*|font-size)$/.test(n))).toEqual([]);
    // A first column measured from the library would move every suit column's start.
    expect(found((_, n, v) => n === "--first" && /cq/.test(v))).toEqual([]);
  });

  it("holds the loading shape back, so that a fast answer does not flash it", () => {
    const of = (selector: string) => Object.fromEntries(rules.filter((r) => r.selector === selector).flatMap((r) => r.declarations));
    expect(of(".skeleton")["opacity"]).toBe("0");
    expect(of(".skeleton")["animation"]).toMatch(/ (1[5-9]\d|[2-9]\d\d)ms forwards$/);
    // With less motion asked for: still held back, but no fade and no pulse.
    expect(raw).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.skeleton \{ animation-duration: 1ms; \}\s*\.bone \{ animation: none; \}/);
  });

  it("keeps the jacket between one and one and a quarter times the letters", () => {
    // Both pictures are cut to their visible pixels, so the CSS height is the height seen.
    const height = (s: string) => parseFloat(rules.find((r) => r.selector === s)?.declarations.find(([n]) => n === "height")?.[1] ?? "");
    const ratio = height(".brand .jacket") / height(".brand .wordmark");
    expect(ratio).toBeGreaterThanOrEqual(1);
    expect(ratio).toBeLessThanOrEqual(1.25);
  });

  it("names the brand once", () => {
    const brand = /<div class="brand">([\s\S]*?)<\/div>/.exec(html)![1]!;
    expect([...brand.matchAll(/alt="([^"]*)"/g)].map((m) => m[1])).toEqual(["", "Strongsuit"]);
  });
});
