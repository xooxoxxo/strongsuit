// Post-build layout check: opens the built landing page in headless Chrome at
// several widths and measures each install command against its box.
// Usage: npm run docs:build && npm run docs:check (CHROME_PATH overrides the browser)
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const WIDTHS = [360, 390, 641, 768, 1440];
const BOXES = 2; // hero and bottom band
const BASE = "/strongsuit/";
const TIMEOUT_MS = 45_000;

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", ".vitepress", "dist");
const die = (msg) => {
  console.error(`check-fit: ${msg}`);
  process.exit(1);
};
if (!existsSync(join(dist, "index.html"))) die("no built site (run npm run docs:build first)");

const chrome = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => p && existsSync(p));
if (!chrome) die("Chrome not found; set CHROME_PATH");

// Runs in the browser: one iframe per width, so media queries see that width.
async function measure(widths, base) {
  const measureAt = async (width) => {
    const frame = document.createElement("iframe");
    frame.style.cssText = `width:${width}px;height:900px;border:0`;
    const loaded = new Promise((r) => (frame.onload = r));
    frame.src = base;
    document.body.append(frame);
    await loaded;
    const doc = frame.contentDocument;
    await doc.fonts.ready;
    return [...doc.querySelectorAll(".cmd:has(.copy)")].map((box) => {
      const text = box.querySelector("code");
      const outer = box.getBoundingClientRect();
      const copy = box.querySelector(".copy").getBoundingClientRect();
      return {
        width,
        text: text.scrollWidth,
        room: text.clientWidth,
        box: Math.round(outer.width),
        inside: copy.right <= outer.right && outer.right <= width,
      };
    });
  };
  const results = await Promise.all(widths.map(measureAt)).then((r) => r.flat(), (e) => ({ error: String(e) }));
  await fetch("/__result", { method: "POST", body: JSON.stringify(results) });
}

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2",
};
let report;
const reported = new Promise((r) => (report = r));
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  if (path === "/__result") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { res.end(); report(JSON.parse(body)); });
    return;
  }
  if (path === "/__fit") {
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><body><script>(${measure})(${JSON.stringify(WIDTHS)}, ${JSON.stringify(BASE)})</script>`);
    return;
  }
  const file = normalize(join(dist, path.startsWith(BASE) ? path.slice(BASE.length) || "index.html" : "404.html"));
  if (!file.startsWith(dist + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.statusCode = 404;
    res.end();
    return;
  }
  res.setHeader("content-type", TYPES[extname(file)] ?? "application/octet-stream");
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const profile = mkdtempSync(join(tmpdir(), "check-fit-"));
const browser = spawn(chrome, [
  "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
  `--user-data-dir=${profile}`, "--window-size=1600,1000", `http://127.0.0.1:${server.address().port}/__fit`,
], { stdio: "ignore" });
const exited = new Promise((r) => { browser.once("exit", r); browser.once("error", r); });
let timer;
const results = await Promise.race([
  reported,
  exited.then(() => null),
  new Promise((r) => (timer = setTimeout(r, TIMEOUT_MS, null))),
]);
clearTimeout(timer);
browser.kill();
await exited;
server.closeAllConnections();
server.close();
try {
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch {
  // a leftover temp profile must not fail the check
}
if (!results) die("the browser gave no measurements");
if (results.error) die(`measuring failed in the browser: ${results.error}`);

const failures = [];
for (const width of WIDTHS) {
  const rows = results.filter((r) => r.width === width);
  if (rows.length !== BOXES) failures.push(`${width}px: found ${rows.length} install boxes, expected ${BOXES}`);
  for (const r of rows) {
    const line = `${width}px: command ${r.text}px in ${r.room}px (box ${r.box}px)`;
    if (process.env.VERBOSE) console.log(`  ${line}`);
    if (r.text > r.room) failures.push(`${line}: cut off`);
    if (!r.inside) failures.push(`${line}: box or copy button sticks out`);
  }
}
if (failures.length) {
  console.error(`check-fit: ${failures.length} failure(s):`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
console.log(`check-fit: install commands fit at ${WIDTHS.join(", ")} px`);
