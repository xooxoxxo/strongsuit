/**
 * `suit sessions [--suit <s>] [--json]`: every session record, newest first,
 * with the suits it wears and whether its process still runs.
 */

import { allSessions, newestFirst, sessionRunning, sessionSuits } from "../../core/launch/sessions.js";
import { escapeText } from "../../core/review/plan.js";
import { err, EXIT, message, out } from "./format.js";

export async function cmdSessions(o: { suit?: string; json?: boolean }): Promise<number> {
  try {
    if (o.suit === "") throw new Error("--suit needs a suit name");
    const sessions = allSessions()
      .filter((r) => o.suit === undefined || sessionSuits(r).includes(o.suit))
      .sort(newestFirst)
      .map((r) => ({ id: r.id, suits: sessionSuits(r), harness: r.harness, cwd: r.cwd, startedAt: r.launchedAt, running: sessionRunning(r) }));
    if (o.json === true) {
      out(JSON.stringify({ state: "ok", sessions }));
      return EXIT.ok;
    }
    if (sessions.length === 0) out("no sessions started by 'suit run'");
    for (const s of sessions) {
      const line = [s.startedAt, s.id, s.suits.join("+"), s.harness, s.cwd].map(escapeText).join("  ");
      out(s.running ? `${line}  (running)` : line);
    }
    return EXIT.ok;
  } catch (e) {
    if (o.json === true) out(JSON.stringify({ state: "error", message: message(e) }));
    else err(escapeText(message(e)));
    return EXIT.error;
  }
}
