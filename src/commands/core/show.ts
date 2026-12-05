/**
 * `suit show <suit> [--json]` (plan Task 15): the suit's components, its
 * review state (`reviewed`, `changed: <keys>`, `needs review`), the pins in
 * the lock and the owners left out at review, with their reasons. A suit
 * whose live files don't stage is `unavailable: <problems>`.
 *
 * With `--json`, stdout holds one JSON document and nothing else. Keys and
 * reasons are raw there; the text form escapes them (`escapeText`).
 */

import { defaultResolver } from "../../core/deps/resolve.js";
import { readLockV2, type LockRead, type SuitLock } from "../../core/lock.js";
import { escapeText } from "../../core/review/plan.js";
import { reviewState, type ReviewState } from "../../core/review/state.js";
import { loadSuitDoc } from "../../core/suits.js";
import { err, EXIT, message, out } from "./format.js";
import { unknownSuit } from "./review.js";

/**
 * One phrase for a review state: `reviewed`, `changed: <keys>` (changed,
 * added and removed keys, sorted), `needs review` (never reviewed), or
 * `unavailable: <problems>` (the live suit doesn't stage: its manifest or a
 * component fails to load). A drift with no changed key, only problems
 * (an unusable dependency copy), reads `changed: <problems>`. Keys go through
 * `esc` (raw by default; `escapeText` for a terminal). Problems are already
 * escaped (`ReviewState.unreadable`).
 */
export function reviewLabel(rs: ReviewState, esc: (s: string) => string = (s) => s): string {
  switch (rs.state) {
    case "current":
      return "reviewed";
    case "unreviewed":
      return "needs review";
    case "unavailable":
      return `unavailable: ${rs.unreadable.join("; ")}`;
    case "drifted": {
      const keys = [...new Set([...rs.changed, ...rs.added, ...rs.removed])].sort();
      return keys.length > 0 ? `changed: ${keys.map(esc).join(", ")}` : `changed: ${rs.unreadable.join("; ")}`;
    }
  }
}

function entryOf(read: LockRead, name: string): SuitLock | undefined {
  return read.state === "ok" && Object.hasOwn(read.lock.suits, name) ? read.lock.suits[name] : undefined;
}

export async function cmdShow(name: string, o: { json?: boolean }): Promise<number> {
  const unknown = unknownSuit(name);
  if (unknown !== undefined) {
    err(unknown);
    return EXIT.usage;
  }
  let doc: ReturnType<typeof loadSuitDoc>;
  let rs: ReviewState;
  const read = readLockV2();
  try {
    doc = loadSuitDoc(name);
    rs = await reviewState(name, read, defaultResolver());
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    err(escapeText(message(e)));
    return EXIT.error;
  }
  const m = doc.manifest;
  const entry = entryOf(read, name);
  const components = {
    skills: m.skills,
    commands: m.commands,
    agents: m.agents,
    rules: m.rules,
    mcp: Object.keys(m.mcp).sort(),
    hooks: m.hooks.map((h) => ({ event: h.event, command: h.command })),
  };
  const pins = Object.entries(entry?.items ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, p]) => ({ key, hash: p.hash, via: p.via, approvedAt: p.approvedAt }));
  const inactive = entry?.inactive ?? [];
  const origin = entry?.origin.kind ?? "unknown";
  const label = reviewLabel(rs);

  if (o.json === true) {
    out(
      JSON.stringify({
        name,
        version: doc.version,
        origin,
        components,
        reviewState: { ...rs, label },
        pins,
        inactive,
        warnings: doc.warnings,
      }),
    );
    return EXIT.ok;
  }

  const list = (xs: string[]): string => (xs.length === 0 ? "none" : xs.map(escapeText).join(", "));
  out(`suit ${name} (v${doc.version}, ${origin}${doc.readOnly ? ", read-only" : ""})`);
  out(`review: ${reviewLabel(rs, escapeText)}`);
  for (const k of ["skills", "commands", "agents", "rules", "mcp"] as const) out(`${k}: ${list(components[k])}`);
  out(`hooks: ${components.hooks.length === 0 ? "none" : ""}`.trimEnd());
  for (const h of components.hooks) out(`  ${h.event}: ${escapeText(h.command)}`);
  if (rs.unreadable.length > 0) {
    out("problems:");
    for (const u of rs.unreadable) out(`  ${u}`);
  }
  out(`pins: ${pins.length === 0 ? "none" : ""}`.trimEnd());
  for (const p of pins) out(`  ${escapeText(p.key)}  ${p.hash.slice(0, 12)}  ${p.via}`);
  if (inactive.length > 0) {
    out("left out:");
    for (const i of inactive) out(`  ${escapeText(i.key)}: ${escapeText(i.reason)}`);
  }
  for (const w of doc.warnings) out(`warning: ${escapeText(w)}`);
  return EXIT.ok;
}
