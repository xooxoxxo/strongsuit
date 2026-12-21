// Post-build checker: asserts the built VitePress site matches the redesign.
// Usage: npm run docs:build && npm run docs:check
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", ".vitepress", "dist");

const read = (rel) => {
  const p = join(dist, rel);
  if (!existsSync(p)) {
    console.error(`check-build: missing ${p} (run npm run docs:build first)`);
    process.exit(1);
  }
  return readFileSync(p, "utf8");
};

const index = read("index.html");
const safety = read("guide/safety.html");

const failures = [];
let passed = 0;
const check = (name, ok) => {
  if (ok) passed++;
  else failures.push(name);
};

const has = (file, label, text) =>
  check(`${label} contains ${JSON.stringify(text)}`, file.includes(text));

for (const t of [
  "Dress your agent for the occasion.",
  "For Claude Code and Codex",
  "npm install -g strongsuit",
  "FIG. 1",
  "LIBRARY",
  "CREATE",
  "REVIEW",
  "WEAR",
  "ANY HARNESS",
  "01 // PROBLEM",
  "02 // WHAT A SUIT DOES",
  "03 // WORKFLOW",
  "Wear one suit today.",
  "Describes the next release",
]) has(index, "index", t);

has(safety, "safety", "FIG. 2");
has(safety, "safety", "DRIFT");

for (const [label, file] of [["index", index], ["safety", safety]]) {
  for (const t of ["lb-masthead", "Bodoni", "cdn.tailwindcss.com", "Material+Symbols", "THESIS:"]) {
    check(`${label} does not contain ${JSON.stringify(t)}`, !file.includes(t));
  }
}

// Inline style attributes only (not <style> blocks or linked CSS).
const hiddenInline = [];
for (const m of index.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
  const v = m[1] ?? m[2] ?? "";
  if (/(^|;)\s*opacity\s*:\s*0\s*(;|$)/i.test(v) || /visibility\s*:\s*hidden/i.test(v)) {
    hiddenInline.push(v);
  }
}
check(
  `index has no inline opacity:0 / visibility:hidden${hiddenInline.length ? ` (found: ${hiddenInline.slice(0, 3).join(" | ")})` : ""}`,
  hiddenInline.length === 0,
);

for (const t of ["og:image", "twitter:card", 'rel="canonical"']) has(index, "index", t);
check(
  'index has <meta name="theme-color" content="#0d0c0a">',
  /<meta\s+name="theme-color"\s+content="#0d0c0a"\s*\/?>/i.test(index),
);

const fontsLink = (index.match(/<link[^>]*fonts\.googleapis\.com[^>]*>/gi) ?? []).join(" ");
for (const t of ["Space+Grotesk", "Ubuntu+Sans", "Space+Mono"]) {
  check(`fonts link contains ${JSON.stringify(t)}`, fontsLink.includes(t));
}

check("sitemap.xml exists", existsSync(join(dist, "sitemap.xml")));

if (failures.length) {
  console.error(`check-build: ${failures.length} check(s) failed (${passed} passed):`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
console.log(`check-build: ${passed} checks passed`);
