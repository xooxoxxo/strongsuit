/**
 * `suit describe <suit> [--json]`: sets the suit's `description`, read from
 * stdin (2 KiB at most) and made one line. Blank input removes it. The
 * description is not part of the review, so the suit stays approved. Saving
 * rewrites `suit.yaml` as `suit edit` does.
 */

import { escapeText } from "../../core/review/plan.js";
import { loadSuitDoc, saveSuitV2 } from "../../core/suits.js";
import { err, EXIT, message, out } from "./format.js";
import { readStdin } from "./stdin.js";

const MAX_BYTES = 2 * 1024;

export async function cmdDescribe(suit: string, o: { json?: boolean }): Promise<number> {
  try {
    const doc = loadSuitDoc(suit);
    if (doc.readOnly) throw new Error(`suit '${suit}' is read-only (a link or a v1 manifest); edit its target`);
    const description = (await readStdin(MAX_BYTES)).replace(/\r\n|[\r\n\u2028\u2029]/g, " ").trim();
    if (description !== (doc.manifest.description ?? "")) {
      const manifest = { ...doc.manifest, description };
      if (description === "") delete (manifest as { description?: string }).description;
      saveSuitV2(manifest, doc.rawHash);
    }
    if (o.json === true) out(JSON.stringify({ state: "ok", suit, description }));
    else out(`${description === "" ? "removed" : "saved"} the description of ${escapeText(suit)}`);
    return EXIT.ok;
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    else err(escapeText(message(e)));
    return EXIT.error;
  }
}
