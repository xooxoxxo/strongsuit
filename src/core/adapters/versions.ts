/**
 * The harness versions each adapter was checked against: one row per
 * adapter. A probe that finds another version reports it untested.
 */

import type { Harness } from "../manifest/types.js";

export interface VersionRow {
  harness: Harness;
  version: string;
  /** YYYY-MM-DD */
  checked: string;
  /** What was checked on this version. */
  probes: string[];
}

export const VERSIONS: readonly VersionRow[] = [
  { harness: "claude", version: "2.1.336", checked: "2026-12-04", probes: ["help-flags", "plugin-validate", "recorder-check", "skill-overrides-same-name"] },
  { harness: "codex", version: "0.173.0", checked: "2026-12-03", probes: ["version", "strict-config-profile", "skills-config", "mcp-enabled"] },
];

/** The row for `h`; throws when the harness has none. */
export function versionRow(h: Harness): VersionRow {
  const row = VERSIONS.find((r) => r.harness === h);
  if (row === undefined) throw new Error(`no checked version for ${h}`);
  return row;
}

/** Undefined when `running` is the checked version; else "checked on <checked>, running <running>". */
export function testedNote(h: Harness, running: string): string | undefined {
  const row = versionRow(h);
  return row.version === running ? undefined : `checked on ${row.version}, running ${running}`;
}
