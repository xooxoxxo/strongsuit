/**
 * `suit migrate [--dry-run]` (plan Task 16): copies the legacy suits,
 * library and claudemd fragments into the strongsuit home
 * (`src/core/migrate.ts`). Copy-only: nothing in `~/.claude` is changed or
 * deleted. A legacy `skillsets`/`agentsuit` root needs `suit legacy-migrate`
 * first.
 */

import fs from "node:fs";
import path from "node:path";
import { applyMigration, defaultLegacyRoot, legacyClaudeHome, planMigration, type MigratePlan } from "../../core/migrate.js";
import { escapeText } from "../../core/review/plan.js";
import { err, EXIT, out } from "./format.js";

function planLines(plan: MigratePlan): string[] {
  const lines: string[] = [];
  for (const s of plan.suits) {
    const name = escapeText(s.name);
    if (s.action === "copy") {
      const origin = s.origin.kind === "remote" ? `remote ${escapeText(s.origin.source)}${s.origin.ref === undefined ? "" : `@${escapeText(s.origin.ref)}`}` : "local";
      lines.push(`suit ${name}: copy (origin ${origin})`);
    } else {
      lines.push(`suit ${name}: skip, ${escapeText(s.reason ?? (s.action === "skip-exists" ? "already migrated" : "unreadable"))}`);
    }
  }
  for (const e of plan.library) {
    const what = `${e.kind}/${escapeText(e.name)}`;
    if (e.action === "copy") lines.push(`${what}: copy`);
    else if (e.action === "copy-link-target") lines.push(`${what}: copy what its link points to`);
    else lines.push(`${what}: skip, already in the library`);
  }
  for (const f of plan.fragments) {
    if (f.action === "copy-as-rule") lines.push(`suit ${escapeText(f.suit)}: claudemd '${escapeText(f.ref)}' becomes rule ${escapeText(f.rule ?? "")}`);
    else lines.push(`suit ${escapeText(f.suit)}: claudemd '${escapeText(f.ref)}' wasn't found; add it as a rule by hand`);
  }
  return lines;
}

export function cmdMigrate(o: { dryRun?: boolean } = {}): number {
  const claudeHome = legacyClaudeHome();
  for (const old of ["skillsets", "agentsuit"]) {
    if (fs.existsSync(path.join(claudeHome, old))) {
      err(`~/.claude/${old} is a legacy root: run 'suit legacy-migrate' first`);
      return EXIT.error;
    }
  }
  const root = defaultLegacyRoot();
  if (!fs.existsSync(root)) {
    out("nothing to migrate: there is no ~/.claude/strongsuit");
    return EXIT.ok;
  }
  const plan = planMigration(root);
  for (const l of planLines(plan)) out(l);
  if (o.dryRun === true) {
    out("dry run: nothing was written");
    return EXIT.ok;
  }
  const r = applyMigration(plan);
  out(`copied ${r.copied}, skipped ${r.skipped}, unresolved ${r.unresolved}; your old suits in ~/.claude/strongsuit are untouched`);
  return EXIT.ok;
}
