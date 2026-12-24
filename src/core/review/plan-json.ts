/**
 * The review plan as data (`suit review <suit> --plan`), for an app that asks
 * the questions itself: what waits for an answer, what a review takes on its
 * own, and a fingerprint of it all. Nothing is decided, committed or
 * published, and the stage is discarded on every path.
 *
 * `planStaged` is the one place the plan and its fingerprint are built, so an
 * answer can be checked against exactly what was listed.
 *
 * Env and header values never leave the CLI: the texts come from a copy of
 * the stage (and of the previous snapshot) with those values hidden. Item
 * hashes, and so the fingerprint, are of the real bytes. An entry that hides
 * a value the owner hasn't approved before says so (`hiddenValues`): an
 * answer can't approve it.
 */

import fs from "node:fs";
import path from "node:path";
import { defaultResolver } from "../deps/resolve.js";
import { canonicalJson, sha256Hex } from "../hash.js";
import { lockFilePath } from "../home.js";
import { LockUnreadableError, readLockV2, type LockRead, type SuitLock } from "../lock.js";
import { HARNESSES, type Harness, type ManifestV2 } from "../manifest/types.js";
import { nativeHookElements, nativeHookIds, nativeItem } from "../native-hooks.js";
import { loadSnapshot } from "../snapshot.js";
import { discardStage, type Stage, type StagedTree } from "../stage.js";
import { loadSuitDoc } from "../suits.js";
import { isContent, type ItemState, type Pending } from "./decide.js";
import { buildPlan, escapeText, planOfSnapshot, type ItemType, type ReviewItemV2, type RiskClass } from "./plan.js";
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
  /** A file item holding something that can run as a program. */
  hasScripts?: true;
  /** `text` hides an env or header value that wasn't approved before: only a terminal review can approve it. */
  hiddenValues?: true;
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

/** Keys whose values are never printed, wherever they sit. */
const PRIVATE = /^(env|headers|http_headers)$/i;
/** A value that only names an environment variable or a keychain entry. */
const REFERENCE = /^\$\{(?:keychain:[^${}]+|(?:env:)?[A-Za-z_][A-Za-z0-9_]*)\}$/;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const at = (v: unknown, k: string): unknown => (isObject(v) && Object.hasOwn(v, k) ? v[k] : undefined);

/** The values hidden so far, so a reason that quotes one can't print it either. */
type Hiding = Set<string>;

/**
 * `v` with every value under an env or headers key hidden. `before` is the
 * approved counterpart when there is one: a value that differs from it says so,
 * without saying what it is.
 */
function hide(v: unknown, before: unknown, compare: boolean, seen: Hiding, inside = false, parent = ""): unknown {
  if (Array.isArray(v)) return v.map((x, i) => hide(x, Array.isArray(before) ? before[i] : undefined, compare, seen, inside, parent));
  if (isObject(v)) {
    // Codex's `shell_environment_policy.set` is env entries under another name.
    const isPrivate = (k: string): boolean => PRIVATE.test(k) || (parent === "shell_environment_policy" && k === "set");
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hide(x, at(before, k), compare, seen, inside || isPrivate(k), k)]));
  }
  if (!inside || (typeof v === "string" && REFERENCE.test(v))) return v;
  seen.add(String(v));
  return compare && v !== before ? "<hidden, changed>" : "<hidden>";
}

/** What item `key` of manifest `m` is made of, as far as it can hold a hidden value. */
function definitionOf(suit: string, m: ManifestV2, xHookIds: Stage["xHookIds"], key: string): unknown {
  if (key.startsWith("mcp:")) return at(m.mcp, key.slice("mcp:".length));
  for (const h of HARNESSES) {
    const block = m.x[h as Harness];
    if (block === undefined) continue;
    const hooks = at(block, "hooks");
    if (key === `x:${h}`) {
      // The block without its native hooks, which are items of their own.
      const rest: Record<string, unknown> = { ...block };
      delete rest.hooks;
      if (isObject(hooks)) rest.hooks = Object.fromEntries(Object.entries(hooks).filter(([, v]) => !Array.isArray(v)));
      else if (hooks !== undefined && !Array.isArray(hooks)) rest.hooks = hooks;
      return rest;
    }
    const ids = xHookIds[h] ?? nativeHookIds(suit, hooks);
    const found = nativeHookElements(hooks).find((_e, n) => nativeItem(h, ids[n]) === key);
    if (found !== undefined) return found.el;
  }
  return undefined;
}

/**
 * The values of `real` that `hidden` (its copy from `hideManifest`, which the
 * text is made of) doesn't show, path → value. Read off that copy, so what
 * counts as hidden can't differ from what is hidden.
 */
function maskedValues(real: unknown, hidden: unknown, where: (string | number)[] = [], out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(real)) real.forEach((x, i) => maskedValues(x, Array.isArray(hidden) ? hidden[i] : undefined, [...where, i], out));
  else if (isObject(real)) for (const [k, x] of Object.entries(real)) maskedValues(x, at(hidden, k), [...where, k], out);
  else if (real !== hidden) out.set(JSON.stringify(where), JSON.stringify(real));
  return out;
}

/**
 * Whether the text of the live pending item `p` hides a value the owner hasn't
 * approved: one that isn't at the same place, the same, in the approved
 * definition of this item (pinned, not refused, and in the previous snapshot
 * with the pinned hash). A hidden text whose values can't be found counts too.
 */
function hidesUnapproved(
  stage: Stage,
  shown: ManifestV2,
  entry: SuitLock | undefined,
  previous: Previous,
  p: Pending,
  masked: boolean,
): boolean {
  const key = p.item.key;
  const values = (suit: string, real: ManifestV2, hidden: ManifestV2, ids: Stage["xHookIds"]): Map<string, string> =>
    maskedValues(definitionOf(suit, real, ids, key), definitionOf(suit, hidden, ids, key));
  const now = values(stage.suit, stage.manifest, shown, stage.xHookIds);
  if (now.size === 0) return masked;
  const pin = entry !== undefined && Object.hasOwn(entry.items, key) ? entry.items[key] : undefined;
  const snap = previous.snap;
  const approved = snap !== undefined && pin !== undefined && pin.via !== "refused" && previous.plan.get(key)?.hash === pin.hash;
  const before = approved
    ? values(snap.ref.suit, snap.body.manifest, hideManifest(snap.body.manifest, undefined, new Set()), snap.body.xHookIds ?? {})
    : new Map<string, string>();
  return [...now].some(([path, value]) => before.get(path) !== value);
}

/** `m` with the env and header values of its MCP servers and x-blocks hidden. */
function hideManifest(m: ManifestV2, before: ManifestV2 | undefined, seen: Hiding): ManifestV2 {
  const mcp = Object.fromEntries(
    Object.keys(m.mcp).map((n) => {
      const was = before !== undefined && Object.hasOwn(before.mcp, n) ? before.mcp[n] : undefined;
      return [n, hide(m.mcp[n], was, was !== undefined, seen)];
    }),
  ) as ManifestV2["mcp"];
  const x: Record<string, unknown> = {};
  for (const h of HARNESSES) {
    const block = m.x[h];
    if (block !== undefined) x[h] = hide(block, before?.x[h], before?.x[h] !== undefined, seen);
  }
  return { ...m, mcp, x: x as ManifestV2["x"] };
}

/**
 * A launch rule's reason quotes the value it refuses (`env P '<path>'`): each
 * quoted value in `seen`, as it is or already through `escapeText`, is hidden.
 * For a path into a suit tree it then names that tree (`<kind>:<name>`, part
 * of the value) without quotes (`placeProblem`), so that is hidden too.
 */
function scrubberOf(seen: Hiding): (s: string) => string {
  const forms = [...seen].filter((v) => v !== "").flatMap((v) => [v, escapeText(v)]);
  // Greedy: a name can hold anything, the closing words included.
  const tree = /('<hidden>' is in )[^]*(, which the suit doesn't have)/g;
  return (s) => forms.reduce((out, v) => out.replaceAll(`'${v}'`, "'<hidden>'"), s).replace(tree, "$1<hidden>$2");
}

/**
 * The scrub for what is written about suit `name`: every env and header value
 * of its suit file and of its approved snapshot. Take it before a review,
 * which replaces that snapshot. What doesn't load has no values to hide: an
 * error about it names fields and paths, never values.
 */
export function suitScrubber(name: string): (s: string) => string {
  const seen: Hiding = new Set();
  try {
    hideManifest(loadSuitDoc(name).manifest, undefined, seen);
  } catch {
    // See above.
  }
  try {
    const read = readLockV2();
    const ref = read.state === "ok" && Object.hasOwn(read.lock.suits, name) ? read.lock.suits[name].snapshot : undefined;
    if (ref !== undefined) hideManifest(loadSnapshot(ref).body.manifest, undefined, seen);
  } catch {
    // See above.
  }
  return scrubberOf(seen);
}

/** The entry for each pending item, its texts taken from the hidden copies. */
function entriesOf(stage: Stage, entry: SuitLock | undefined, pending: Pending[], previous: Previous, seen: Hiding): PlanEntry[] {
  const snap = previous.snap;
  const byKey = (items: ReviewItemV2[]): Map<string, ReviewItemV2> => new Map(items.map((i) => [i.key, i]));
  const shown = hideManifest(stage.manifest, snap?.body.manifest, seen);
  const now = byKey(buildPlan({ ...stage, manifest: shown }));
  const before = byKey(
    snap === undefined ? [] : planOfSnapshot({ ...snap, body: { ...snap.body, manifest: hideManifest(snap.body.manifest, undefined, seen) } }),
  );
  const lines = (s: string): string => s.split("\n").map(escapeText).join("\n");
  /** The approved detail of `key`, hidden; never the unhidden one. */
  const approved = (key: string): string => {
    const found = before.get(key);
    if (found === undefined) throw new Error(`${key}: the previous snapshot's detail can't be shown`);
    return found.detail;
  };

  return pending.map((p) => {
    const { item, state } = p;
    let text: string;
    let hidden = false;
    if (state === "removed") {
      // Either the approved detail, or `pendingFrom`'s "unknown" line.
      text = previous.plan.get(item.key)?.detail === item.detail ? approved(item.key) : item.detail;
    } else {
      const found = now.get(item.key);
      if (found === undefined) throw new Error(`${item.key}: no text to show`);
      text = found.detail;
      hidden = hidesUnapproved(stage, shown, entry, previous, p, text !== item.detail);
    }
    const e: PlanEntry = {
      key: item.key,
      type: item.type,
      change: state,
      risk: item.risk,
      reason: item.reason,
      text: lines(text),
      optional: !(item.restriction || item.type === "manifest"),
    };
    if (p.previousDetail !== undefined) e.previousText = lines(approved(item.key));
    if (p.refusedBefore === true) e.refusedBefore = true;
    if (item.type === "file" && state !== "removed" && holdsScripts(stage.trees[item.key])) e.hasScripts = true;
    if (hidden) e.hiddenValues = true;
    return e;
  });
}

/**
 * The plan of an already staged suit against its lock entry, as `suit review`
 * plans it (refused items are pending again). `parentsFirst` is left to the
 * caller: it is about other suits, and the fingerprint doesn't cover it.
 */
export function planStaged(stage: Stage, entry: SuitLock | undefined): Omit<ReviewPlanJson, "parentsFirst"> {
  const { items, pending, previous } = planAgainst(stage, entry, true);
  const blockers = blockersOf(stage, items, entry, true);
  const blocked = new Set(blockers.map((b) => b.key));
  const leftOut = stage.inactive.filter((i) => !blocked.has(i.key)).map((i) => ({ key: i.key, reason: i.reason }));
  const auto = pending.map((p) => isContent(p, stage.origin));

  const seen: Hiding = new Set();
  const entries = entriesOf(stage, entry, pending, previous, seen);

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
        hiddenValues: entries[i].hiddenValues === true,
      })),
      blockers,
      leftOut,
    }),
  );

  const warnings = [...stage.warnings];
  if (previous.warning !== undefined) warnings.push(previous.warning);
  if (seen.size > 0) warnings.push(`env and header values are hidden here; 'suit review ${stage.suit}' in a terminal shows them`);
  const scrub = scrubberOf(seen);
  const shown = (l: { key: string; reason: string }[]): { key: string; reason: string }[] =>
    l.map((i) => ({ key: i.key, reason: escapeText(scrub(i.reason)) }));

  return {
    state: "ok",
    suit: stage.suit,
    origin: stage.origin,
    fingerprint,
    waiting: entries.filter((_e, i) => !auto[i]),
    automatic: entries.filter((_e, i) => auto[i]),
    blockers: shown(blockers),
    leftOut: shown(leftOut),
    warnings: warnings.map((w) => escapeText(scrub(w))),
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
