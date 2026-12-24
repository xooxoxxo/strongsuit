/**
 * `suit list [--json]` (plan Task 15): every suit, with its origin
 * (`local`, `remote`, `unknown`) and review state (`reviewState`).
 *
 * With `--json`, stdout holds
 * `{ suits: [{ name, origin, review, state, extends, readOnly, description? }] }`
 * and nothing else. `extends` is the manifest's `extends` list and `readOnly` is true for a
 * v1 manifest or a linked suit dir. A suit that fails to load gets
 * `extends: []` and `readOnly: true`.
 */

import { defaultResolver } from "../../core/deps/resolve.js";
import { originOf, readLockV2 } from "../../core/lock.js";
import { escapeText } from "../../core/review/plan.js";
import { reviewState } from "../../core/review/state.js";
import { listSuitNames, loadSuitDoc } from "../../core/suits.js";
import { err, EXIT, message, out } from "./format.js";
import { reviewLabel } from "./show.js";

export async function cmdList(o: { json?: boolean }): Promise<number> {
  const names = listSuitNames();
  const read = readLockV2();
  const rows: { name: string; origin: string; review: string; state: string; extends: string[]; readOnly: boolean; description?: string }[] = [];
  const shown: string[] = [];
  try {
    for (const name of names) {
      const rs = await reviewState(name, read, defaultResolver());
      let ext: string[] = [];
      let readOnly = true;
      let description: string | undefined;
      try {
        const doc = loadSuitDoc(name);
        ext = [...(doc.manifest.extends ?? [])];
        readOnly = doc.readOnly;
        description = doc.manifest.description || undefined;
      } catch {
        // unloadable: keep extends [] and readOnly true
      }
      rows.push({ name, origin: originOf(read, name), review: reviewLabel(rs), state: rs.state, extends: ext, readOnly, ...(description === undefined ? {} : { description }) });
      shown.push(reviewLabel(rs, escapeText));
    }
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    err(escapeText(message(e)));
    return EXIT.error;
  }

  if (o.json === true) {
    out(JSON.stringify({ suits: rows }));
    return EXIT.ok;
  }
  if (rows.length === 0) {
    out("no suits yet: suit new <name>");
    return EXIT.ok;
  }
  const width = Math.max(...rows.map((r) => r.name.length));
  const originWidth = Math.max(...rows.map((r) => r.origin.length));
  rows.forEach((r, i) => out(`${r.name.padEnd(width)}  ${r.origin.padEnd(originWidth)}  ${shown[i]}`));
  return EXIT.ok;
}
