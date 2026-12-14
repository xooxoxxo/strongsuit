/**
 * `suit run [suit] [harness] [-- args]` and `suit resume [id]` on the core (plan
 * Task 14), with one review path before every launch.
 *
 * For each layer of the spec (and each layer it extends):
 * 1. `inspectSuit`: nothing is committed. A layer never reviewed, with no
 *    one to answer, exits `needsReview` before anything is written (R4).
 * 2. Something that needs the owner (`needsConfirm`), with a terminal: one
 *    full review with the CLI's batch prompt. A refused restriction exits
 *    `refused`; other refusals are recorded and the launch uses the rest.
 * 3. Otherwise a `contentOnly` review when there is content to take, a
 *    dependency copy to repair (R30), a blocker to confirm, or no review
 *    yet: no prompt, so a launch never quietly uses an old copy.
 * 4. What still waits for the owner is only reported. `suit run` never
 *    re-asks an item refused before (R29); `suit review` does.
 * Then `launchSuit`. All of `suit run`'s own lines go to stderr.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { adapterFor, resolveHarness } from "../../core/adapters/index.js";
import type { Harness } from "../../core/manifest/types.js";
import { homeShown } from "../../core/home.js";
import { verifyDepArtifact } from "../../core/deps/resolve.js";
import { parseLayerSpec } from "../../core/layers.js";
import { launchSuit } from "../../core/launch/run.js";
import { sessionById, sessionHome, sessionsFor, type SessionRecord } from "../../core/launch/sessions.js";
import { readLockV2 } from "../../core/lock.js";
import { inspectSuit } from "../../core/review/inspect.js";
import { escapePath, escapeText } from "../../core/review/plan.js";
import { NativeHooksNeedReviewError, RejectedRestrictionError, reviewSuit } from "../../core/review/review-suit.js";
import { listSuitNames, loadSuitDoc } from "../../core/suits.js";
import { findSuitrc, readSuitrc } from "../../suitrc.js";
import { err, EXIT, formatOutcome, message } from "./format.js";
import { decideCallbacks, interactive } from "./prompt.js";
import { unknownSuit } from "./review.js";

export interface RunFlags {
  strict?: boolean;
  allowDegradedSecurity?: string;
  allowUntested?: boolean;
  noInput?: boolean;
  continue?: boolean;
}

let spawnOverride: typeof spawn | null = null;

/** Test seam (`runCli`): the spawn `launchSuit` uses; `null` restores `child_process.spawn`. */
export function setLaunchSpawn(s: typeof spawn | null): void {
  spawnOverride = s;
}

const needsReview = (s: string): string => `suit '${escapeText(s)}' needs review: run 'suit review ${escapeText(s)}'`;

export async function cmdRun(spec: string | undefined, harnessName: string | undefined, args: string[], o: RunFlags): Promise<number> {
  const picked = resolveHarness(harnessName);
  if (!picked.ok) {
    err(escapeText(picked.message));
    return EXIT.usage;
  }
  if (o.continue === true) {
    // The session's own harness decides; a different one named here is a mistake.
    const { continue: _, ...flags } = o;
    return cmdResume(undefined, args, flags, harnessName === undefined ? undefined : picked.harness);
  }
  if (spec === undefined) {
    // A .suitrc only suggests until trusted repo selection lands (M6, design §4).
    const rc = findSuitrc(process.cwd());
    if (rc !== null) {
      let s: string;
      try {
        s = readSuitrc(rc);
      } catch (e) {
        err(escapeText(message(e)));
        return EXIT.usage;
      }
      err(`this directory suggests suit '${escapeText(s)}' (${escapeText(rc)}); run 'suit run ${escapeText(s)}'`);
      return EXIT.usage;
    }
    const names = listSuitNames();
    err(`name a suit: suit run <suit> (suits: ${names.length === 0 ? "none" : names.join(", ")})`);
    return EXIT.usage;
  }
  return runPath(spec, picked.harness, args, o, undefined);
}

/** Whether `r` can be resumed: a harness that names its own sessions must have left one. */
function resumable(r: SessionRecord): boolean {
  const picked = resolveHarness(r.harness);
  // A harness with no adapter says so itself.
  if (!picked.ok) return true;
  const find = adapterFor(picked.harness).nativeIdIn;
  return find === undefined || r.nativeId !== undefined || find(sessionHome(r.id)) !== undefined;
}

/** The launch flags `suit resume` takes (ruling R42): the blocked hint names them, so a resume must accept them. */
export type ResumeFlags = Omit<RunFlags, "continue">;

export async function cmdResume(id: string | undefined, args: string[], o: ResumeFlags, expectHarness?: Harness): Promise<number> {
  let resumeId: string;
  let suit: string;
  let harness: Harness;
  if (id === undefined) {
    const here = sessionsFor(process.cwd());
    // Only a session of the same harness and suit stands in for the newest one: a bare resume never lands in another conversation (L2).
    const newest = here[0];
    const latest = newest === undefined ? undefined : (here.find((r) => r.harness === newest.harness && r.suit === newest.suit && resumable(r)) ?? newest);
    if (latest === undefined) {
      err("no session started by 'suit run' in this directory: name one with 'suit resume <id>'");
      return EXIT.usage;
    }
    if (latest !== newest) err(`the latest session here has no ${newest.harness} thread to resume; resuming ${escapeText(latest.id)}`);
    ({ id: resumeId, suit, harness } = latest);
  } else {
    const rec = sessionById(id);
    if (rec === undefined) {
      err(`session ${escapeText(id)} wasn't started by 'suit run'; resume it with 'claude --resume ${escapeText(id)}'`);
      return EXIT.usage;
    }
    // A session resumes where it started: claude keeps its sessions per directory.
    if (path.resolve(process.cwd()) !== rec.cwd) {
      err(`session ${escapeText(id)} started in ${escapePath(homeShown(rec.cwd))}; cd there and resume`);
      return EXIT.usage;
    }
    ({ id: resumeId, suit, harness } = rec);
  }
  if (expectHarness !== undefined && expectHarness !== harness) {
    err(`the latest session here ran on ${harness}, not ${expectHarness}: run 'suit resume' to continue it`);
    return EXIT.usage;
  }
  // The session's own harness: its record decides, so a resume can't land in another harness's home.
  const picked = resolveHarness(harness);
  if (!picked.ok) {
    err(escapeText(`session ${resumeId} ran on ${harness}: ${picked.message}`));
    return EXIT.usage;
  }
  // The session's own suit, whatever this directory suggests now.
  return runPath(suit, harness, args, o, resumeId);
}

/** The spec's layers and every layer they extend (from the live suit files), each once. */
function layersOf(names: string[]): string[] {
  const seen: string[] = [];
  const visit = (n: string): void => {
    if (seen.includes(n)) return;
    seen.push(n);
    let parents: string[] = [];
    try {
      parents = loadSuitDoc(n).manifest.extends;
    } catch {
      // Review reports a suit file that doesn't load.
    }
    for (const p of parents) visit(p);
  };
  for (const n of names) visit(n);
  return seen;
}

/** A pinned dependency copy of `layer`'s lock entry no longer verifies (R30: the contentOnly review repairs it). */
function copyNeedsRepair(layer: string): boolean {
  const read = readLockV2();
  if (read.state !== "ok" || !Object.prototype.hasOwnProperty.call(read.lock.suits, layer)) return false;
  return read.lock.suits[layer].deps.some((d) => d.status === "pinned" && d.artifact !== undefined && !verifyDepArtifact(d).ok);
}

/** The review path for one layer: undefined to go on, else the exit code. */
async function reviewLayer(layer: string, tty: boolean): Promise<number | undefined> {
  const insp = await inspectSuit(layer);
  if (!insp.reviewed && !tty) {
    err(needsReview(layer));
    return EXIT.needsReview;
  }

  try {
    if (insp.needsConfirm.length > 0 && tty) {
      // One full review: content is decided the same way, the rest with one prompt.
      await reviewSuit(layer, { interactive: true, ...decideCallbacks(), print: err });
      return undefined;
    }
    if (insp.content.length > 0 || insp.blocked.length > 0 || !insp.reviewed || copyNeedsRepair(layer)) {
      await reviewSuit(layer, { contentOnly: true, interactive: false, print: err });
    }
  } catch (e) {
    if (e instanceof RejectedRestrictionError) {
      for (const l of formatOutcome(e)) err(l);
      // R33: its native hooks predate hook ids; a full review fixes that.
      if (e instanceof NativeHooksNeedReviewError) {
        err(needsReview(layer));
        return EXIT.needsReview;
      }
      return EXIT.refused;
    }
    // contentOnly can't carry what was approved (the previous snapshot doesn't load), or the lock is unreadable.
    err(escapeText(message(e)));
    return EXIT.error;
  }

  if (insp.needsConfirm.length > 0) {
    const n = insp.needsConfirm.length;
    err(`${escapeText(layer)} has ${n} ${n === 1 ? "change" : "changes"} waiting for your approval: run 'suit review ${escapeText(layer)}'`);
  }
  return undefined;
}

async function runPath(spec: string, harness: Harness, args: string[], o: RunFlags, resumeId: string | undefined): Promise<number> {
  let names: string[];
  try {
    names = parseLayerSpec(spec);
  } catch (e) {
    err(escapeText(message(e)));
    return EXIT.usage;
  }
  for (const n of names) {
    const unknown = unknownSuit(n);
    if (unknown !== undefined) {
      err(unknown);
      return EXIT.usage;
    }
  }

  // A refused argument blocks before any review is asked for or written (P28).
  const refused = adapterFor(harness).parseArgs(args).refused;
  if (refused.length > 0) {
    for (const r of refused) err(escapeText(r.message));
    return EXIT.blocked;
  }

  const tty = interactive(o.noInput);
  for (const layer of layersOf(names)) {
    const code = await reviewLayer(layer, tty);
    if (code !== undefined) return code;
  }

  let outcome: Awaited<ReturnType<typeof launchSuit>>;
  try {
    const launch: Parameters<typeof launchSuit>[0] = { spec, harness, cwd: process.cwd(), args, print: err };
    if (resumeId !== undefined) launch.resumeId = resumeId;
    if (o.strict !== undefined) launch.strict = o.strict;
    if (o.allowDegradedSecurity !== undefined) launch.degradedConsent = o.allowDegradedSecurity;
    if (o.allowUntested !== undefined) launch.allowUntested = o.allowUntested;
    outcome = await launchSuit(launch, spawnOverride ?? spawn);
  } catch (e) {
    // A failed spawn (R41): the launcher already removed the secret file.
    err(`${harness} didn't start: ${escapeText(message(e))}`);
    return EXIT.error;
  }

  if (outcome.kind === "exited") return outcome.code;
  switch (outcome.reason) {
    case "needs-review":
      for (const s of outcome.suits ?? []) err(needsReview(s));
      if ((outcome.suits ?? []).length === 0) for (const d of outcome.details) err(d);
      return EXIT.needsReview;
    case "blocked":
      for (const d of outcome.details) err(d);
      if (outcome.lossDigest !== undefined) err(`to launch anyway with exactly these losses: --allow-degraded-security ${outcome.lossDigest}`);
      return EXIT.blocked;
    case "invalid":
      for (const d of outcome.details) err(d);
      return EXIT.error;
  }
}
