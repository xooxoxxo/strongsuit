/**
 * `suit status [--json]` (plan Task 15): the sessions `suit run` started
 * from the cwd, latest first, up to 5, with suit, harness and time. The
 * current shell's session is `STRONGSUIT_SESSION_ID` when it is set (the
 * launcher sets it in the session's environment).
 *
 * With `--json`, stdout holds `{ current, sessions }` and nothing else.
 */

import { sessionById, sessionsFor, type SessionRecord } from "../../core/launch/sessions.js";
import { escapeText } from "../../core/review/plan.js";
import { EXIT, out } from "./format.js";

const LIMIT = 5;

export async function cmdStatus(o: { json?: boolean }): Promise<number> {
  const sessions = sessionsFor(process.cwd()).slice(0, LIMIT);
  const id = process.env.STRONGSUIT_SESSION_ID;
  const current: SessionRecord | null = id ? (sessionById(id) ?? null) : null;

  if (o.json === true) {
    out(JSON.stringify({ current, sessions }));
    return EXIT.ok;
  }
  if (id) {
    out(current === null ? `this shell: session ${escapeText(id)} (no record)` : `this shell: ${escapeText(current.id)} in suit ${escapeText(current.suit)} (${current.harness})`);
  }
  if (sessions.length === 0) {
    out("no sessions started by 'suit run' in this directory");
    return EXIT.ok;
  }
  out("sessions in this directory (latest first):");
  for (const s of sessions) {
    const mark = s.id === current?.id ? "*" : " ";
    out(`${mark} ${escapeText(s.id)}  ${escapeText(s.suit)}  ${s.harness}  ${escapeText(s.launchedAt)}`);
  }
  return EXIT.ok;
}
