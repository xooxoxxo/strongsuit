/**
 * `suit prune [--dry-run]` (plan Task 16b): `pruneCache` and its report.
 * What went (or with `--dry-run`, what would go) is on stdout, one path per
 * line (cache paths, then stale secret files under the home), then a
 * summary; a refused prune exits 1 on stderr with nothing removed.
 */

import { sweepStaleSecretFiles } from "../../core/launch/secret-file.js";
import { pruneCache } from "../../core/prune.js";
import { escapeText } from "../../core/review/plan.js";
import { err, EXIT, type ExitCode, out } from "./format.js";

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function cmdPrune(opts: { dryRun?: boolean } = {}): ExitCode {
  const dryRun = opts.dryRun === true;
  const r = pruneCache({ dryRun });
  if (r.refused !== undefined) {
    err(r.refused);
    return EXIT.error;
  }
  // Secret files a killed launcher left (R53 m2), relative to the home.
  const secrets = sweepStaleSecretFiles({ dryRun });
  if (r.removed.length === 0 && secrets.length === 0) {
    out(`nothing to prune; kept ${r.kept}`);
    return EXIT.ok;
  }
  const verb = dryRun ? "would remove" : "removed";
  for (const p of [...r.removed, ...secrets]) out(`${verb} ${escapeText(p)}`);
  out(`${dryRun ? "would free" : "freed"} ${size(r.bytesFreed)}; kept ${r.kept}`);
  return EXIT.ok;
}
