/**
 * The review flow (plan Task 19): stage the suit, plan it, decide each
 * pending item, publish the approved snapshot and commit the lock with a
 * compare-and-set on the revision read at the start.
 *
 * Principle 7: restrictions fail closed, conveniences fail open.
 * - A rejected restriction (permissions, a required hook, an `x-` block, a
 *   native hook, settings, or the removal of one of these) or a rejected
 *   `manifest` item (extends/model, ruling 19b) refuses the snapshot.
 * - So does a restriction the stage holds inactive (a required hook or an
 *   `x-` block with a literal secret or a bad dependency, C10).
 * - Refusing, or any error before publication (a `confirm` that throws on
 *   Ctrl-C included), discards the stage and leaves the lock and the
 *   previous snapshot as they were.
 * - Rejected optional hooks, file components and MCP servers are dropped and
 *   recorded inactive as "not approved". Their previous pins, and the pins of
 *   owners the stage holds inactive, are carried forward unchanged, so a
 *   refused change still shows as changed next time (`--yes` can't approve it).
 * - A review that would change nothing returns `current` without committing.
 *
 * Replaces legacy `up.ts` `reviewSuit` and the delta review in `sync.ts`.
 * An entry without pins no longer counts as "trusted local": only the lock's
 * recorded origin does, and a missing or unreadable lock never does.
 */

import { defaultResolver, type IntegrityResolver } from "../deps/resolve.js";
import { canonicalJson } from "../hash.js";
import { lockFilePath } from "../home.js";
import { commitSuitLock, LockUnreadableError, readLockV2, type Origin, type PinnedItem, type SuitLock } from "../lock.js";
import type { Permissions } from "../manifest/permissions.js";
import type { FileKind, ManifestV2 } from "../manifest/types.js";
import { loadSnapshot, publishSnapshot, snapshotDigest, SnapshotTamperError } from "../snapshot.js";
import type { SnapshotBody, SnapshotRef } from "../snapshot-types.js";
import { discardStage, stageSuit, type Stage, type StageSource } from "../stage.js";
import { decide, type DecideOptions, type Pending } from "./decide.js";
import { buildPlan, escapeText, planOfSnapshot, type ReviewItemV2 } from "./plan.js";
import { pendingFrom } from "./state.js";

export interface ReviewSuitOptions {
  /** Where to stage from; the library by default. */
  source?: StageSource;
  /** --yes: approves new non-red items (never changed ones). */
  yes?: boolean;
  /** Whether a human can answer; defaults to whether stdin is a TTY. */
  interactive?: boolean;
  confirm?: (p: Pending) => Promise<boolean>;
  /** Asks once about a local suit's batch (D6). */
  confirmBatch?: DecideOptions["confirmBatch"];
  print?: (l: string) => void;
  resolver?: IntegrityResolver;
  /** --allow-young-deps */
  allowYoungDeps?: boolean;
  /** --update: re-resolve floating packages instead of keeping their recorded pins (D2). */
  update?: boolean;
}

export interface ReviewOutcome {
  state: "current" | "updated";
  snapshot: SnapshotRef;
  inactive: { key: string; reason: string }[];
  warnings: string[];
  /** The lock entry's revision after this review. */
  revision: number;
}

/**
 * The suit was refused: the lock and the previous snapshot are unchanged.
 * Keys and reasons can carry manifest text, so the message escapes them.
 */
export class RejectedRestrictionError extends Error {
  readonly keys: string[];
  constructor(refused: { key: string; reason: string }[]) {
    super(
      `suit refused; the lock and the previous snapshot are unchanged:\n  ${refused.map((r) => `${escapeText(r.key)}: ${escapeText(r.reason)}`).join("\n  ")}`,
    );
    this.name = "RejectedRestrictionError";
    this.keys = refused.map((r) => r.key);
  }
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];
const NOT_APPROVED = "not approved";

type BodyInactive = SnapshotBody["inactive"][number];

/**
 * The approved body: the staged manifest without every owner in `rejected`
 * or held inactive by the stage, `hookIds` filtered by the same indices
 * (order kept), deps of kept owners only, and the stage's inactive list plus
 * each rejected item as "not approved". `keep` names the trees to publish.
 */
function approvedBody(stage: Stage, rejected: string[]): { body: SnapshotBody; keep: string[] } {
  const src = stage.manifest;
  const off = new Set([...rejected, ...stage.inactive.map((i) => i.key)]);
  const manifest: ManifestV2 = { ...src };
  for (const kind of FILE_KINDS) manifest[kind] = src[kind].filter((n) => !off.has(`${kind}:${n}`));
  const mcp: ManifestV2["mcp"] = Object.create(null);
  for (const n of Object.keys(src.mcp)) if (!off.has(`mcp:${n}`)) mcp[n] = src.mcp[n];
  manifest.mcp = mcp;
  const keptHooks = src.hooks.map((_h, i) => i).filter((i) => !off.has(`hook:${stage.hookIds[i]}`));
  manifest.hooks = keptHooks.map((i) => src.hooks[i]);
  const hookIds = keptHooks.map((i) => stage.hookIds[i]);

  const owners = new Set([...Object.keys(mcp).map((n) => `mcp:${n}`), ...hookIds.map((id) => `hook:${id}`)]);
  const inactive: BodyInactive[] = stage.inactive.map((i) =>
    i.required === undefined ? { key: i.key, reason: i.reason } : { key: i.key, reason: i.reason, required: i.required },
  );
  for (const key of rejected) {
    inactive.push(key.startsWith("hook:") ? { key, reason: NOT_APPROVED, required: false } : { key, reason: NOT_APPROVED });
  }
  const keep: string[] = [];
  for (const kind of FILE_KINDS) for (const n of manifest[kind]) if (Object.hasOwn(stage.trees, `${kind}:${n}`)) keep.push(`${kind}:${n}`);
  return {
    body: {
      manifest,
      hookIds,
      deps: stage.deps.filter((d) => owners.has(d.owner)),
      inactive,
      sourceManifestHash: stage.sourceManifestHash,
    },
    keep,
  };
}

/** True when the snapshot loads and verifies. A missing one is republished; publishing over a tampered one is refused. */
function snapshotIntact(ref: SnapshotRef): boolean {
  try {
    loadSnapshot(ref);
    return true;
  } catch (err) {
    if (err instanceof SnapshotTamperError) return false;
    throw err;
  }
}

/** What the entry's previous snapshot approved, loaded once. */
interface Previous {
  /** Its plan by item key: the approved details (the lock holds hashes only, D7). */
  plan: Map<string, ReviewItemV2>;
  /**
   * Its permissions, which `decide` compares a permissions change with (D6):
   * `{}` when there was no snapshot, undefined when it doesn't load and
   * verify (then no change counts as narrowing).
   */
  permissions: Permissions | undefined;
  warning?: string;
}

/**
 * Loads the entry's previous snapshot with `planOfSnapshot`. A tampered or
 * missing one (`SnapshotTamperError`), or one that can't be planned, is a
 * warning: its details and permissions count as unknown. The details are a
 * convenience (they fail open); unknown permissions make no change count as
 * narrowing (that fails closed).
 */
function previousOf(entry: SuitLock | undefined): Previous {
  if (entry?.snapshot === undefined) return { plan: new Map(), permissions: {} };
  try {
    const snap = loadSnapshot(entry.snapshot);
    return { plan: new Map(planOfSnapshot(snap).map((i) => [i.key, i])), permissions: snap.body.manifest.permissions };
  } catch (err) {
    const why = err instanceof SnapshotTamperError ? "doesn't verify" : "can't be read";
    const msg = err instanceof Error ? err.message : String(err);
    return { plan: new Map(), permissions: undefined, warning: `the previous snapshot ${why} (${escapeText(msg)}); its details are unknown` };
  }
}

const publicInactive = (list: BodyInactive[]): { key: string; reason: string }[] => list.map((i) => ({ key: i.key, reason: i.reason }));

/**
 * Reviews suit `name` and publishes what was approved. Throws
 * `RejectedRestrictionError` (refused, nothing changed), `LockUnreadableError`
 * (checked first, before staging), staging errors, and `LockConflictError`
 * when another review committed since the lock was read: run it again.
 */
export async function reviewSuit(name: string, opts: ReviewSuitOptions = {}): Promise<ReviewOutcome> {
  // 1. The lock, read once.
  const read = readLockV2();
  if (read.state === "unreadable") throw new LockUnreadableError(lockFilePath(), read.error);
  const entry: SuitLock | undefined =
    read.state === "ok" && Object.prototype.hasOwnProperty.call(read.lock.suits, name) ? read.lock.suits[name] : undefined;
  const origin: Origin = entry?.origin ?? { kind: "unknown" };
  const revision = entry?.revision ?? null;

  // 2. Stage.
  const resolver = opts.resolver ?? defaultResolver();
  // D2: the lock's deps go in as `previous`, so a package keeps its recorded pin.
  const stageOpts: Parameters<typeof stageSuit>[4] = { previous: entry?.deps ?? [] };
  if (opts.allowYoungDeps !== undefined) stageOpts.allowYoungDeps = opts.allowYoungDeps;
  if (opts.update !== undefined) stageOpts.update = opts.update;
  const stage = await stageSuit(name, opts.source ?? { kind: "library" }, origin.kind, resolver, stageOpts);
  let consumed = false;
  try {
    const warnings = [...stage.warnings];

    // C10: a restriction the stage holds inactive refuses the suit.
    const blocked = stage.inactive.filter((i) => i.required === true || i.key.startsWith("x:"));
    if (blocked.length > 0) throw new RejectedRestrictionError(blocked.map((i) => ({ key: i.key, reason: i.reason })));

    // 3. Plan, and what is pending against the lock. Owners the stage holds
    // inactive are still listed: their pins are not removed.
    // The previous snapshot, loaded once: the approved details, and the
    // permissions a live permissions change is compared with (D6).
    const items = buildPlan(stage);
    const held = stage.inactive.map((i) => i.key);
    const previous = previousOf(entry);
    if (previous.warning !== undefined) warnings.push(previous.warning);
    const pending = pendingFrom(items, entry, held, previous.plan);
    const perms = pending.find((p) => p.item.type === "permissions" && p.state !== "removed");
    if (perms !== undefined && previous.permissions !== undefined) perms.previousPermissions = previous.permissions;

    // 4. Decide: one batch for a local suit, one item at a time otherwise
    // (nothing is printed when nothing is pending).
    const decideOpts: DecideOptions = { name, origin: origin.kind };
    if (opts.yes !== undefined) decideOpts.yes = opts.yes;
    if (opts.interactive !== undefined) decideOpts.interactive = opts.interactive;
    if (opts.confirm !== undefined) decideOpts.confirm = opts.confirm;
    if (opts.confirmBatch !== undefined) decideOpts.confirmBatch = opts.confirmBatch;
    if (opts.print !== undefined) decideOpts.print = opts.print;
    const decisions = await decide(pending, decideOpts);

    // 5. A rejected restriction, or a rejected manifest item (ruling 19b), refuses the suit.
    const refused = decisions.filter((d) => !d.approved && (d.item.restriction || d.item.type === "manifest"));
    if (refused.length > 0) {
      throw new RejectedRestrictionError(
        refused.map((d) => ({ key: d.item.key, reason: d.state === "removed" ? "removal not approved" : NOT_APPROVED })),
      );
    }

    // 6. The approved body. Only live items reach here rejected (removals of optional items are approved).
    const rejected = decisions.filter((d) => !d.approved && d.state !== "removed").map((d) => d.item.key);
    const { body, keep } = approvedBody(stage, rejected);
    const inactive = publicInactive(body.inactive);

    // 7. Pins: new approvals stamped now; every other pin of a key still
    // listed (unchanged, rejected, or held inactive) carried forward as it
    // was, so a refusal never drops a pin and --yes can't re-approve drift.
    const now = new Date().toISOString();
    const fresh = new Map(decisions.filter((d) => d.approved && d.state !== "removed").map((d) => [d.item.key, d]));
    const pinnedBefore = (key: string): PinnedItem | undefined =>
      entry !== undefined && Object.prototype.hasOwnProperty.call(entry.items, key) ? entry.items[key] : undefined;
    const pins: Record<string, PinnedItem> = Object.create(null);
    for (const item of items) {
      const d = fresh.get(item.key);
      const old = pinnedBefore(item.key);
      if (d !== undefined) {
        // decide never approves with "refused" or "refused-noninteractive".
        pins[item.key] = { hash: item.hash, restriction: item.restriction, approvedAt: now, via: d.via };
      } else if (old !== undefined) {
        pins[item.key] = old;
      } else if (!rejected.includes(item.key)) {
        throw new Error(`${item.key}: neither pinned nor decided`);
      }
    }
    for (const key of held) {
      const old = pinnedBefore(key);
      if (old !== undefined) pins[key] = old;
    }

    // 8. Nothing would change: the snapshot already holds exactly this body,
    // and the pins and inactive list are the lock's. Current; no commit.
    if (
      entry?.snapshot !== undefined &&
      snapshotDigest(stage, body, keep) === entry.snapshot.digest &&
      canonicalJson(pins) === canonicalJson(entry.items) &&
      canonicalJson(inactive) === canonicalJson(entry.inactive) &&
      snapshotIntact(entry.snapshot)
    ) {
      consumed = true;
      discardStage(stage);
      return { state: "current", snapshot: entry.snapshot, inactive, warnings, revision: entry.revision };
    }

    // 9. Publish; this consumes the stage whatever happens.
    consumed = true;
    const snapshot = publishSnapshot(stage, body, keep);

    // 10. Commit. A LockConflictError propagates: another review won; run again.
    const written = commitSuitLock(name, revision, {
      origin,
      sourceManifestHash: stage.sourceManifestHash,
      items: pins,
      deps: body.deps,
      inactive,
      snapshot,
    });
    return { state: "updated", snapshot, inactive, warnings, revision: written };
  } catch (err) {
    if (!consumed) {
      try {
        discardStage(stage);
      } catch {
        // Keep the original error.
      }
    }
    throw err;
  }
}
