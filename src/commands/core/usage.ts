/**
 * `suit usage [--refresh] [--json]`: how often each skill, command, agent and
 * MCP server was used, from the saved index of Claude Code's session logs.
 * `--refresh` brings the index up to date first, with `progress <read> <total>`
 * lines on stderr.
 *
 * With `--json`, stdout holds one `UsageJson` document (or
 * `{ state: "error", message }` with exit 1) and nothing else.
 */

import fs from "node:fs";
import path from "node:path";
import { claudeConfigDir, libraryDir } from "../../core/home.js";
import { escapeText } from "../../core/review/plan.js";
import { listSuitNames, loadSuitDoc } from "../../core/suits.js";
import { readUsage, type UsageIndex } from "../../core/usage/index-file.js";
import { refreshUsage } from "../../core/usage/scan.js";
import { err, EXIT, message, out } from "./format.js";

type Kind = "skills" | "commands" | "agents" | "mcp";

export interface UsageItem {
  kind: Kind;
  name: string;
  uses: number;
  usesInSuits: number;
  /** YYYY-MM-DD, local. */
  lastUsed: string;
  /** Skills and MCP servers only. */
  outputTokens?: number;
  /** The last 30 days with a use, oldest first. */
  days: [string, number][];
}

export interface UsageJson {
  state: "ok";
  updatedAt: string | null;
  busy: boolean;
  logs: { read: number; total: number };
  items: UsageItem[];
}

const PROGRESS_MS = 250;
const DAYS = 30;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A name typed as `/name` that is a skill and not also a command. `used`: the
 * logs know a skill of this name, so it need not be in a skills folder (a
 * project's or a bundled one is not).
 */
function isTypedSkill(name: string, used: boolean): boolean {
  const claude = claudeConfigDir();
  const command = [path.join(libraryDir(), "commands", name), path.join(libraryDir(), "commands", `${name}.md`), path.join(claude, "commands", `${name}.md`)];
  if (command.some((p) => fs.existsSync(p))) return false;
  return used || isDir(path.join(libraryDir(), "skills", name)) || isDir(path.join(claude, "skills", name));
}

/** Names of the library's and every loadable suit's MCP servers. */
function mcpNames(): Set<string> {
  const names = new Set<string>();
  try {
    for (const file of fs.readdirSync(path.join(libraryDir(), "mcp"))) {
      if (file.endsWith(".yaml")) names.add(file.slice(0, -".yaml".length));
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  for (const suit of listSuitNames()) {
    try {
      for (const name of Object.keys(loadSuitDoc(suit).manifest.mcp)) names.add(name);
    } catch {
      // A suit that can't be loaded names nothing.
    }
  }
  return names;
}

/** The configured name behind a server as tool names write it, when only one fits. */
function serverName(key: string, names: Set<string>): string {
  const fits = [...names].filter((n) => n.replace(/[^A-Za-z0-9_-]/g, "_") === key);
  return fits.length === 1 ? fits[0]! : key;
}

interface Sum {
  uses: number;
  usesInSuits: number;
  outputTokens: number;
  lastUsed: string;
  days: Map<string, number>;
}

function summarise(index: UsageIndex): UsageItem[] {
  const sums = new Map<string, Sum>();
  const typed = new Map<string, boolean>();
  const used = new Set(index.logs.flatMap((log) => Object.keys(log.counts)));
  const skillFor = (key: string): string => {
    if (!key.startsWith("commands:")) return key;
    const name = key.slice("commands:".length);
    let is = typed.get(name);
    if (is === undefined) typed.set(name, (is = isTypedSkill(name, used.has(`skills:${name}`))));
    return is ? `skills:${name}` : key;
  };
  for (const log of index.logs) {
    for (const [key, days] of Object.entries(log.counts)) {
      const as = skillFor(key);
      let sum = sums.get(as);
      if (!sum) sums.set(as, (sum = { uses: 0, usesInSuits: 0, outputTokens: 0, lastUsed: "", days: new Map() }));
      for (const [day, [uses, tokens]] of Object.entries(days)) {
        sum.uses += uses;
        if (log.inSuits) sum.usesInSuits += uses;
        sum.outputTokens += tokens;
        if (day > sum.lastUsed) sum.lastUsed = day;
        if (uses > 0) sum.days.set(day, (sum.days.get(day) ?? 0) + uses);
      }
    }
  }

  const servers = mcpNames();
  const items = [...sums].map(([key, sum]): UsageItem => {
    const colon = key.indexOf(":");
    const kind = key.slice(0, colon) as Kind;
    const name = key.slice(colon + 1);
    return {
      kind,
      name: kind === "mcp" ? serverName(name, servers) : name,
      uses: sum.uses,
      usesInSuits: sum.usesInSuits,
      lastUsed: sum.lastUsed,
      ...(kind === "skills" || kind === "mcp" ? { outputTokens: sum.outputTokens } : {}),
      days: [...sum.days].sort(([a], [b]) => (a < b ? -1 : 1)).slice(-DAYS),
    };
  });
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return items.sort((a, b) => b.uses - a.uses || order(a.name, b.name) || order(a.kind, b.kind));
}

async function buildUsage(refresh: boolean): Promise<UsageJson> {
  let busy = false;
  let progress: { read: number; total: number } | undefined;
  if (refresh) {
    let printed = -Infinity;
    const result = await refreshUsage({
      onProgress: (read, total) => {
        progress = { read, total };
        if (read < total && Date.now() - printed < PROGRESS_MS) return;
        printed = Date.now();
        err(`progress ${read} ${total}`);
      },
    });
    busy = result.busy === true;
    // No log on disk, so the scan reported nothing; the index may still hold deleted ones.
    if (!busy && !progress) {
      progress = { read: 0, total: 0 };
      err("progress 0 0");
    }
  }
  const index = readUsage();
  return {
    state: "ok",
    updatedAt: index.updatedAt,
    busy,
    logs: progress ?? { read: index.total, total: index.total },
    items: summarise(index),
  };
}

function table(items: UsageItem[]): string[] {
  const rows = [
    ["KIND", "NAME", "USES", "IN SUITS", "LAST USED", "OUTPUT TOKENS"],
    ...items.map((i) => [i.kind, escapeText(i.name), String(i.uses), String(i.usesInSuits), i.lastUsed, String(i.outputTokens ?? "")]),
  ];
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c]!)).join("  ").trimEnd());
}

export async function cmdUsage(o: { refresh?: boolean; json?: boolean }): Promise<number> {
  let usage: UsageJson;
  try {
    usage = await buildUsage(o.refresh === true);
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    else err(escapeText(message(e)));
    return EXIT.error;
  }
  if (o.json === true) {
    out(JSON.stringify(usage));
    return EXIT.ok;
  }
  if (usage.busy) err("another refresh is running; this is what is saved so far");
  if (usage.items.length > 0) table(usage.items).forEach(out);
  else {
    const refreshed = o.refresh === true && !usage.busy;
    out(usage.updatedAt === null && !refreshed ? "no usage saved yet: suit usage --refresh" : "no uses found");
  }
  return EXIT.ok;
}
