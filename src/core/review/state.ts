/**
 * Review state (plan Task 18): what is pending against the lock, and whether
 * a suit's live content still matches what was reviewed.
 *
 * `pendingFrom` is used by the review flow (Task 19). `reviewState` is the
 * drift report `prepare()` warns from (spec gap 10): it changes nothing
 * persistent. Its temporary stage is removed on every path, and dependencies
 * are checked against the lock's records, never downloaded.
 */

import type { DepRecord } from "../deps/detect.js";
import { verifyDepArtifact, type IntegrityResolver } from "../deps/resolve.js";
import { lockFilePath } from "../home.js";
import { launchProblem, type LaunchTarget } from "../launch-rules.js";
import { LockUnreadableError, type LockRead, type SuitLock } from "../lock.js";
import { ManifestError } from "../manifest/types.js";
import type { SnapshotRef } from "../snapshot-types.js";
import { discardStage, LiteralSecretError, stageSuit, type Stage } from "../stage.js";
import type { Pending } from "./decide.js";
import { buildPlan, escapeText, type ItemType, type ReviewItemV2, type RiskClass } from "./plan.js";

const FILE_KINDS = new Set(["skills", "commands", "agents", "rules"]);
const WHOLE_KEYS = new Set<ItemType>(["permissions", "settings", "manifest"]);
const RISK: Record<ItemType, RiskClass> = {
  file: "orange",
  mcp: "orange",
  manifest: "orange",
  hook: "red",
  xhook: "red",
  x: "red",
  permissions: "red",
  settings: "red",
};

/**
 * The item type a pinned key names, from its prefix. An unrecognised key is
 * treated as red (`x`), so its removal is never shown as harmless.
 */
function typeOfKey(key: string): ItemType {
  if (WHOLE_KEYS.has(key as ItemType)) return key as ItemType;
  const prefix = key.slice(0, key.indexOf(":"));
  if (FILE_KINDS.has(prefix)) return "file";
  if (prefix === "mcp" || prefix === "hook" || prefix === "xhook" || prefix === "x") return prefix;
  return "x";
}

/**
 * `resolver` in `check` mode whatever staging asks for (C5): nothing is
 * downloaded. Each owner's previous records come from `lockDeps` (the lock
 * entry's), matched by owner.
 */
export function checkingResolver(resolver: IntegrityResolver, lockDeps: DepRecord[]): IntegrityResolver {
  return {
    resolve: (deps, opts) => {
      const owners = new Set(deps.map((d) => d.owner));
      return resolver.resolve(deps, { ...opts, mode: "check", previous: lockDeps.filter((d) => owners.has(d.owner)) });
    },
  };
}

/**
 * `checkingResolver`, except for an owner whose npm and pypi packages all
 * have a `pinned` lock record and one of those copies no longer verifies
 * (deleted from the cache, say): that owner is resolved in prefetch mode
 * against its lock records, without `update`, which repairs the copies at
 * the recorded versions (ruling R30). A different dependency set comes back
 * unpinned (`CLOSURE_CHANGED`). An owner with any package the lock has no
 * pinned record of is only checked, so nothing new is ever downloaded.
 */
export function repairingResolver(resolver: IntegrityResolver, lockDeps: DepRecord[]): IntegrityResolver {
  return {
    resolve: (deps, opts) => {
      const owners = new Set(deps.map((d) => d.owner));
      const previous = lockDeps.filter((d) => owners.has(d.owner));
      const byKey = new Map(previous.map((d) => [d.key, d]));
      const packages = deps.filter((d) => d.kind === "npm" || d.kind === "pypi");
      const recorded = packages.map((d) => byKey.get(d.key));
      const repair =
        packages.length > 0 &&
        recorded.every((r) => r !== undefined && r.status === "pinned") &&
        recorded.some((r) => !verifyDepArtifact(r!).ok);
      if (!repair) return resolver.resolve(deps, { ...opts, mode: "check", previous });
      return resolver.resolve(deps, { ...opts, mode: "prefetch", previous, update: false });
    },
  };
}

/**
 * A stage made in check mode (`checkingResolver`) holds an owner inactive
 * when it needs a package the lock has no record of: a new owner, or one
 * whose package changed. Such an owner isn't broken, it is unreviewed. The
 * returned stage no longer holds it, so the plan lists it as new or changed
 * (its detail shows the package unfetched); deciding it takes a review that
 * prefetches. Other held owners stay held.
 */
export function unholdUnfetched(stage: Stage, lockDeps: DepRecord[]): Stage {
  const known = new Set(lockDeps.map((d) => d.key));
  const unfetched = (owner: string): boolean =>
    stage.deps.some((d) => d.owner === owner && (d.kind === "npm" || d.kind === "pypi") && d.status !== "pinned" && !known.has(d.key));
  const inactive = stage.inactive.filter((i) => !(depReason(stage.deps, i.key) !== undefined && unfetched(i.key)));
  return inactive.length === stage.inactive.length ? stage : { ...stage, inactive };
}

/** The detail a removed item shows when the previous snapshot's plan doesn't have it. */
const UNKNOWN_DETAIL = "(previous detail unknown)";

/**
 * The items to decide: `new` (not pinned), `changed` (pinned with another
 * hash), then `removed` (pinned keys the plan no longer has, in lock order).
 * A removed item keeps the pinned hash and `restriction`, which is all
 * `decide` looks at for it (C25).
 *
 * The lock holds hashes only (D7): the approved detail of a changed or
 * removed item comes from `previous`, the plan of the entry's previous
 * snapshot (`planOfSnapshot`), keyed by item key, and only when its hash is
 * the pinned one. Otherwise the previous detail is unknown.
 *
 * `held` names the owners the stage holds inactive: they are still listed,
 * so a pin for one is not `removed` (its pin is carried forward).
 *
 * A pin `via: "refused"` records an explicit no. While its item is
 * unchanged it is decided (not pending; the review leaves the owner out); a
 * changed one asks again. A refused item that leaves the suit is not a
 * removal to approve: it was never part of the approved suit.
 * `reconsiderRefused` (`suit review`, ruling R29) lists an unchanged
 * refused item as `new` with `refusedBefore`, so a mistaken no can be undone.
 * `listLeftOut` lists an unchanged approved item the lock holds inactive as
 * `new` with `leftOutBefore`: publishing it again takes a yes. A changed item
 * that was refused or left out keeps that mark.
 */
export function pendingFrom(
  items: ReviewItemV2[],
  lock: SuitLock | undefined,
  held: Iterable<string> = [],
  previous: Map<string, ReviewItemV2> = new Map(),
  opts: { reconsiderRefused?: boolean; listLeftOut?: boolean } = {},
): Pending[] {
  const pinned = lock?.items ?? {};
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(pinned, k);
  /** The approved detail of pinned `key`: only one whose hash is the pin's. */
  const approved = (key: string): string | undefined => {
    const p = previous.get(key);
    return p !== undefined && p.hash === pinned[key].hash ? p.detail : undefined;
  };
  const leftOut = new Set(opts.listLeftOut === true ? lock?.inactive.map((i) => i.key) : []);
  const out: Pending[] = [];
  for (const item of items) {
    // Left out before it was ever approved: the owner was never asked about it.
    if (!has(item.key)) out.push({ item, state: "new", ...(leftOut.has(item.key) ? { unseen: true as const } : {}) });
    else if (opts.reconsiderRefused === true && pinned[item.key].via === "refused" && pinned[item.key].hash === item.hash) {
      out.push({ item, state: "new", refusedBefore: true });
    } else if (pinned[item.key].hash !== item.hash) {
      const before = approved(item.key);
      // Changed bytes don't undo a no, or a leaving out: it still takes a yes.
      const wasOut = pinned[item.key].via === "refused" ? { refusedBefore: true } : leftOut.has(item.key) ? { leftOutBefore: true as const } : {};
      out.push({ item, state: "changed", ...(before === undefined ? {} : { previousDetail: before }), ...wasOut });
    } else if (leftOut.has(item.key) && pinned[item.key].via !== "refused") {
      out.push({ item, state: "new", leftOutBefore: true });
    }
  }
  const live = new Set([...items.map((i) => i.key), ...held]);
  for (const key of Object.keys(pinned)) {
    if (live.has(key) || pinned[key].via === "refused") continue;
    const p = pinned[key];
    const type = typeOfKey(key);
    out.push({
      item: { key, type, risk: RISK[type], reason: "removed", detail: approved(key) ?? UNKNOWN_DETAIL, hash: p.hash, restriction: p.restriction },
      state: "removed",
    });
  }
  return out;
}

export interface ReviewState {
  state: "current" | "drifted" | "unreviewed" | "unavailable";
  /**
   * Pinned keys whose live hash differs, or that are live again but the lock
   * lists inactive (so the snapshot lacks them). Sorted. Raw keys: escape
   * them (`escapeText`) before printing.
   */
  changed: string[];
  /** Live keys without a pin (sorted; raw, escape before printing). */
  added: string[];
  /** Pinned keys gone from the live suit, and components missing from the library (sorted; raw, escape before printing). */
  removed: string[];
  /** Escaped, ready to print: `"manifest: <error>"`, `"skills:s: not in library"`, `"mcp:a: dependency copy missing"`. */
  unreadable: string[];
  snapshot?: SnapshotRef;
  revision: number | null;
}

const NOT_IN_LIBRARY = "not in library";

/** The first unusable dependency record of `owner`: why the stage holds it inactive. */
function depReason(deps: DepRecord[], owner: string): string | undefined {
  const bad = deps.find((d) => d.owner === owner && d.status !== "pinned");
  return bad === undefined ? undefined : (bad.reason ?? `dependency ${bad.kind} '${bad.spec}' is ${bad.status}`);
}

/** A live problem staging hit, as one `unreadable` line. */
function stageProblem(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const where = err instanceof ManifestError || err instanceof LiteralSecretError ? "manifest" : "stage";
  return `${where}: ${escapeText(msg)}`;
}

/**
 * Whether suit `name`'s live content still matches its reviewed snapshot.
 * Stages the live suit (dependencies in `check` mode, the lock's records for
 * each owner as `previous`), plans it, compares with the lock and discards
 * the stage. Live problems never throw: a manifest that won't stage is
 * `unavailable`, a missing component is `removed` (reason in `unreadable`),
 * an unusable dependency copy is in `unreadable`. A key the lock lists
 * inactive that the stage still holds inactive is not drift (its pin, if
 * any, was carried forward unchanged); one that is live again is drift.
 * Throws only `LockUnreadableError`.
 *
 * This compares live content with the lock only. It does not load or verify
 * the snapshot: `current` does not mean the snapshot is safe to launch
 * (`loadSnapshot` checks that, and fails closed).
 */
export async function reviewState(
  name: string,
  read: LockRead,
  resolver: IntegrityResolver,
  onDir?: (dir: string) => void,
): Promise<ReviewState> {
  if (read.state === "unreadable") throw new LockUnreadableError(lockFilePath(), read.error);
  const entry: SuitLock | undefined =
    read.state === "ok" && Object.prototype.hasOwnProperty.call(read.lock.suits, name) ? read.lock.suits[name] : undefined;
  const revision = entry?.revision ?? null;
  const empty = { changed: [], added: [], removed: [], unreadable: [] };
  if (entry?.snapshot === undefined) return { state: "unreviewed", ...empty, revision };
  const snapshot = entry.snapshot;

  let stage: Stage;
  try {
    stage = await stageSuit(name, { kind: "library" }, entry.origin.kind, checkingResolver(resolver, entry.deps), onDir === undefined ? {} : { onDir });
  } catch (err) {
    // stageSuit leaves nothing behind when it throws.
    return { state: "unavailable", ...empty, unreadable: [stageProblem(err)], snapshot, revision };
  }

  try {
    const items = buildPlan(stage);
    const pinned = entry.items;
    const isPinned = (k: string): boolean => Object.prototype.hasOwnProperty.call(pinned, k);
    const lockInactive = new Set(entry.inactive.map((i) => i.key));
    const changed: string[] = [];
    const added: string[] = [];
    const removed: string[] = [];
    const unreadable: string[] = [];

    // The trees the reviewed suit has: live files not left out at review.
    const keptTrees = items.filter((i) => i.type === "file" && !lockInactive.has(i.key)).map((i) => i.key);
    /** An owner the review turned off because a tree it needs was left out, and still would. */
    const stillOff = (key: string): boolean => {
      const m = stage.manifest;
      let target: LaunchTarget | undefined;
      if (key.startsWith("mcp:") && Object.hasOwn(m.mcp, key.slice("mcp:".length))) target = { server: m.mcp[key.slice("mcp:".length)] };
      const at = key.startsWith("hook:") ? stage.hookIds.indexOf(key.slice("hook:".length)) : -1;
      if (at !== -1) target = { hook: m.hooks[at].command };
      if (target === undefined) return false;
      return launchProblem(key, target, stage.deps.filter((d) => d.owner === key), keptTrees) !== undefined;
    };

    for (const item of items) {
      if (!isPinned(item.key)) added.push(item.key);
      // An explicit no for these very bytes: left out on purpose, not drift.
      else if (pinned[item.key].via === "refused" && pinned[item.key].hash === item.hash) continue;
      else if (pinned[item.key].hash !== item.hash) changed.push(item.key);
      // Live now but left out of the snapshot (held or not approved at
      // review): drift even when the live bytes match the carried-forward
      // pin, unless it is off only because a tree it needs is still left out.
      else if (lockInactive.has(item.key) && !stillOff(item.key)) changed.push(item.key);
    }
    const held = new Set<string>();
    for (const i of stage.inactive) {
      held.add(i.key);
      if (lockInactive.has(i.key)) continue; // held at review too: its pin was carried forward
      if (i.reason === NOT_IN_LIBRARY) {
        removed.push(i.key);
        unreadable.push(`${escapeText(i.key)}: ${escapeText(i.reason)}`);
        continue;
      }
      const dep = depReason(stage.deps, i.key);
      if (dep !== undefined) unreadable.push(`${escapeText(i.key)}: ${escapeText(dep)}`);
      else if (isPinned(i.key)) changed.push(i.key); // newly held for its content (a literal secret)
      else added.push(i.key);
    }
    const live = new Set([...items.map((i) => i.key), ...held]);
    for (const key of Object.keys(pinned)) if (!live.has(key) && pinned[key].via !== "refused") removed.push(key);

    changed.sort();
    added.sort();
    removed.sort();
    const drifted = changed.length + added.length + removed.length + unreadable.length > 0;
    return { state: drifted ? "drifted" : "current", changed, added, removed, unreadable, snapshot, revision };
  } finally {
    discardStage(stage);
  }
}
