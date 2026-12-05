/**
 * `suit migrate [--dry-run]` (plan Task 16): copies the legacy suits,
 * library and claudemd fragments into the strongsuit home
 * (`src/core/migrate.ts`). Copy-only: nothing in `~/.claude` is changed or
 * deleted. A legacy `skillsets`/`agentsuit` root needs `suit legacy-migrate`
 * first.
 */

import fs from "node:fs";
import path from "node:path";
import { within } from "../../core/copy.js";
import { userHome } from "../../core/home.js";
import { applyMigration, defaultLegacyRoot, FRAGMENT_NOT_FOUND, legacyClaudeHome, planMigration, type MigratePlan } from "../../core/migrate.js";
import { escapePath, escapeText } from "../../core/review/plan.js";
import { err, EXIT, out } from "./format.js";

/** `p` as `~/…` when it is under the home folder, else as is; escaped. */
export function shownPath(p: string): string {
  const home = userHome();
  if (!within(home, p)) return escapePath(p);
  const rel = path.relative(home, p);
  return escapePath(rel === "" ? "~" : `~/${rel.split(path.sep).join("/")}`);
}

function planLines(plan: MigratePlan): string[] {
  const lines: string[] = [];
  for (const s of plan.suits) {
    const name = escapeText(s.name);
    if (s.action === "copy") {
      const origin = s.origin.kind === "remote" ? `remote ${escapeText(s.origin.source)}${s.origin.ref === undefined ? "" : `@${escapeText(s.origin.ref)}`}` : "local";
      const note = s.reason === undefined ? "" : `; note: it ${escapeText(s.reason)}`;
      lines.push(`suit ${name}: copy (origin ${origin})${note}`);
    } else {
      lines.push(`suit ${name}: skip, ${escapeText(s.reason ?? (s.action === "skip-exists" ? "already migrated" : "unreadable"))}`);
    }
  }
  for (const e of plan.library) {
    const what = `${e.kind}/${escapeText(e.name)}`;
    if (e.action === "copy") lines.push(`${what}: copy`);
    else if (e.action === "copy-link-target") lines.push(`${what}: copy what its link points to`);
    else if (e.action === "skip-exists") lines.push(`${what}: skip, already in the library`);
    else lines.push(`${what}: left out, ${escapeText(e.reason ?? "unreadable")}`);
  }
  for (const f of plan.fragments) {
    if (f.action === "copy-as-rule") lines.push(`suit ${escapeText(f.suit)}: claudemd '${escapeText(f.ref)}' becomes rule ${escapeText(f.rule ?? "")}`);
    else lines.push(`suit ${escapeText(f.suit)}: claudemd '${escapeText(f.ref)}' ${escapeText(f.reason ?? FRAGMENT_NOT_FOUND)}; add it as a rule by hand`);
  }
  return lines;
}

export function cmdMigrate(o: { dryRun?: boolean } = {}): number {
  const claudeHome = legacyClaudeHome();
  for (const old of ["skillsets", "agentsuit"]) {
    if (fs.existsSync(path.join(claudeHome, old))) {
      err(`${shownPath(path.join(claudeHome, old))} is a legacy root: run 'suit legacy-migrate' first`);
      return EXIT.error;
    }
  }
  const root = defaultLegacyRoot();
  if (!fs.existsSync(root)) {
    out(`nothing to migrate: there is no ${shownPath(root)}`);
    return EXIT.ok;
  }
  const plan = planMigration(root);
  if (plan.suits.length + plan.library.length === 0) {
    out(`nothing to migrate: ${shownPath(root)} holds no suits or library entries`);
    return EXIT.ok;
  }
  for (const l of planLines(plan)) out(l);
  if (o.dryRun === true) {
    out("dry run: nothing was written");
    return EXIT.ok;
  }
  const r = applyMigration(plan);
  out(
    `copied ${r.copied}, skipped ${r.skipped}, unreadable ${r.unreadable}, unresolved ${r.unresolved}; ` +
      `your old suits in ${shownPath(root)} are untouched`,
  );
  // Nothing could be read at all: that is a failure, not a migration (R47).
  if (r.unreadable > 0 && r.copied + r.skipped === 0) {
    err(`nothing in ${shownPath(root)} could be read; see the lines above`);
    return EXIT.error;
  }
  return EXIT.ok;
}
