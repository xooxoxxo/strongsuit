/**
 * The review plan as data (`suit review <suit> --plan`), for an app that asks
 * the questions itself: what waits for an answer, what a review takes on its
 * own, and a fingerprint of it all. Nothing is decided, committed or
 * published, and the stage is discarded on every path.
 *
 * `planStaged` is the one place the plan and its fingerprint are built, so an
 * answer can be checked against exactly what was listed.
 *
 * The texts are the terminal review's: env and header values are shown. A
 * literal secret is already redacted in the stage; one in the approved
 * snapshot (approved when less was recognised) is redacted here, in the text
 * only. Hashes and the pending comparison stay on the real details.
 */

import fs from "node:fs";
import path from "node:path";
import { defaultResolver } from "../deps/resolve.js";
import { canonicalJson, sha256Hex } from "../hash.js";
import { lockFilePath } from "../home.js";
import { findLiteralSecrets, redact, TOKEN_PATTERN } from "../manifest/secrets.js";
import { LockUnreadableError, readLockV2, type LockRead, type SuitLock } from "../lock.js";
import { discardStage, type Stage, type StagedTree } from "../stage.js";
import { loadSuitDoc } from "../suits.js";
import { isContent, type ItemState, type Pending } from "./decide.js";
import { escapeText, planOfSnapshot, type ItemType, type RiskClass } from "./plan.js";
import { blockersOf, planAgainst, stageForReview, type Previous, type ReviewSuitOptions } from "./review-suit.js";
import { reviewState } from "./state.js";

export interface PlanEntry {
  key: string;
  type: ItemType;
  change: ItemState;
  risk: RiskClass;
  reason: string;
  /** What is being approved (a removed item: what was), each line through `escapeText`. */
  text: string;
  /** What was approved before, for a changed item. */
  previousText?: string;
  /** False: a no ends the review (a restriction, or type `manifest`). */
  optional: boolean;
  refusedBefore?: true;
  /** Approved earlier, but left out of what is published now; `changed` when it was also edited. */
  leftOutBefore?: true;
  /** A file item holding something that can run as a program. */
  hasScripts?: true;
}

export interface ReviewPlanJson {
  state: "ok";
  suit: string;
  origin: "local" | "remote" | "unknown";
  fingerprint: string;
  /** Extended suits not `current`, in layer order (base first). */
  parentsFirst: string[];
  waiting: PlanEntry[];
  automatic: PlanEntry[];
  /** What refuses the suit before anything is asked. Keys are raw. */
  blockers: { key: string; reason: string }[];
  /** Owners that stay out whatever is answered. Keys are raw. */
  leftOut: { key: string; reason: string }[];
  warnings: string[];
}

const SCRIPT = /\.(sh|py|js|mjs|cjs|ts|rb|pl)$/i;

/** An executable file, a `#!` line, or a script's extension (on a file, a link or its target). */
function holdsScripts(t: StagedTree): boolean {
  const single = fs.lstatSync(t.root).isFile();
  return t.entries.some((e) => {
    if (e.type === "symlink") return SCRIPT.test(e.path) || SCRIPT.test(e.target ?? "");
    if (e.type !== "file") return false;
    if (e.mode === "755" || SCRIPT.test(e.path)) return true;
    return /^#!/m.test(fs.readFileSync(single ? t.root : path.join(t.root, ...e.path.split("/")), "latin1"));
  });
}

/**
 * What was approved, by key, with recognised literal secrets redacted: in the
 * manifest as staging does it, and, for what a component file holds, by the
 * token pattern staging refuses files with.
 */
function approvedDetails(previous: Previous): Map<string, string> {
  const snap = previous.snap;
  if (snap === undefined) return new Map();
  const manifest = redact(snap.body.manifest, findLiteralSecrets(snap.body.manifest));
  const tokens = new RegExp(TOKEN_PATTERN.source, `${TOKEN_PATTERN.flags.replace("g", "")}g`);
  return new Map(planOfSnapshot({ ...snap, body: { ...snap.body, manifest } }).map((i) => [i.key, i.detail.replace(tokens, "<token>")]));
}

/** The entry for each pending item. */
function entriesOf(stage: Stage, pending: Pending[], previous: Previous): PlanEntry[] {
  const redacted = approvedDetails(previous);
  /** The approved detail of `key` as it may be shown; never the unredacted one. */
  const approved = (key: string): string => {
    const found = redacted.get(key);
    if (found === undefined) throw new Error(`${key}: the previous snapshot's detail can't be shown`);
    return found;
  };
  const lines = (s: string): string => s.split("\n").map(escapeText).join("\n");
  return pending.map((p) => {
    const { item, state } = p;
    const e: PlanEntry = {
      key: item.key,
      type: item.type,
      change: state,
      risk: item.risk,
      reason: item.reason,
      // A removed item's detail is what was approved, or `pendingFrom`'s "unknown" line.
      text: lines(state === "removed" && previous.plan.get(item.key)?.detail === item.detail ? approved(item.key) : item.detail),
      optional: !(item.restriction || item.type === "manifest"),
    };
    if (p.previousDetail !== undefined) e.previousText = lines(approved(item.key));
    if (p.refusedBefore === true) e.refusedBefore = true;
    if (p.leftOutBefore === true) e.leftOutBefore = true;
    if (item.type === "file" && state !== "removed" && holdsScripts(stage.trees[item.key])) e.hasScripts = true;
    return e;
  });
}

/**
 * The plan of an already staged suit against its lock entry, as `suit review`
 * plans it (refused items are pending again). `parentsFirst` is left to the
 * caller: it is about other suits, and the fingerprint doesn't cover it.
 */
export function planStaged(stage: Stage, entry: SuitLock | undefined): Omit<ReviewPlanJson, "parentsFirst"> {
  const { items, pending, previous } = planAgainst(stage, entry, true, true);
  const blockers = blockersOf(stage, items, entry, true);
  const blocked = new Set(blockers.map((b) => b.key));
  const leftOut = stage.inactive.filter((i) => !blocked.has(i.key)).map((i) => ({ key: i.key, reason: i.reason }));
  const auto = pending.map((p) => isContent(p, stage.origin));

  const entries = entriesOf(stage, pending, previous);

  // Everything listed, by hash: no warnings, no times.
  const fingerprint = sha256Hex(
    canonicalJson({
      suit: stage.suit,
      revision: entry?.revision ?? null,
      origin: stage.origin,
      sourceManifestHash: stage.sourceManifestHash,
      pending: pending.map((p, i) => ({
        key: p.item.key,
        state: p.state,
        hash: p.item.hash,
        previous: p.previousDetail === undefined ? null : sha256Hex(p.previousDetail),
        automatic: auto[i],
      })),
      blockers,
      leftOut,
    }),
  );

  const warnings = [...stage.warnings];
  if (previous.warning !== undefined) warnings.push(previous.warning);
  const shown = (l: { key: string; reason: string }[]): { key: string; reason: string }[] =>
    l.map((i) => ({ key: i.key, reason: escapeText(i.reason) }));

  return {
    state: "ok",
    suit: stage.suit,
    origin: stage.origin,
    fingerprint,
    waiting: entries.filter((_e, i) => !auto[i]),
    automatic: entries.filter((_e, i) => auto[i]),
    blockers: shown(blockers),
    leftOut: shown(leftOut),
    warnings: warnings.map(escapeText),
  };
}

/** The suits `extends` reaches from `parents`, base first; one that doesn't load has no known parents. */
function ancestors(suit: string, parents: string[]): string[] {
  const seen = new Set([suit]);
  const out: string[] = [];
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    let next: string[] = [];
    try {
      next = loadSuitDoc(name).manifest.extends;
    } catch {
      // It is still listed: it can't be current.
    }
    next.forEach(visit);
    out.push(name);
  };
  parents.forEach(visit);
  return out;
}

/**
 * Stages suit `name` as `suit review` does (packages may be downloaded to the
 * cache), plans it and discards the stage. Commits and publishes nothing.
 * Throws `LockUnreadableError` and staging errors. `onStage` hears of every
 * staging dir as it is made, for a caller that has to clean up on a signal.
 */
export async function planReview(
  name: string,
  opts: Pick<ReviewSuitOptions, "resolver" | "source"> & { onStage?: (dir: string) => void } = {},
): Promise<ReviewPlanJson> {
  const read: LockRead = readLockV2();
  if (read.state === "unreadable") throw new LockUnreadableError(lockFilePath(), read.error);
  const entry: SuitLock | undefined =
    read.state === "ok" && Object.prototype.hasOwnProperty.call(read.lock.suits, name) ? read.lock.suits[name] : undefined;

  const stage = await stageForReview(name, entry, opts, opts.onStage);
  let plan: Omit<ReviewPlanJson, "parentsFirst">;
  let parents: string[];
  try {
    plan = planStaged(stage, entry);
    parents = ancestors(name, stage.manifest.extends);
  } finally {
    discardStage(stage);
  }

  const parentsFirst: string[] = [];
  const resolver = opts.resolver ?? defaultResolver();
  for (const parent of parents) {
    if ((await reviewState(parent, read, resolver, opts.onStage)).state !== "current") parentsFirst.push(parent);
  }
  const { state, suit, origin, fingerprint, ...rest } = plan;
  return { state, suit, origin, fingerprint, parentsFirst, ...rest };
}
