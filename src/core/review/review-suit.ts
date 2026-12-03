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
 *   recorded inactive as "not approved".
 *
 * Replaces legacy `up.ts` `reviewSuit` and the delta review in `sync.ts`.
 * An entry without pins no longer counts as "trusted local": only the lock's
 * recorded origin does, and a missing or unreadable lock never does.
 */

import { defaultResolver, type IntegrityResolver } from "../deps/resolve.js";
import { digestOf } from "../hash.js";
import { lockFilePath } from "../home.js";
import { commitSuitLock, LockUnreadableError, readLockV2, type Origin, type PinnedItem, type SuitLock } from "../lock.js";
import type { FileKind, ManifestV2 } from "../manifest/types.js";
import { loadSnapshot, publishSnapshot, SnapshotTamperError } from "../snapshot.js";
import type { SnapshotBody, SnapshotRef } from "../snapshot-types.js";
import { discardStage, stageSuit, type Stage, type StageSource } from "../stage.js";
import { decide, type DecideOptions, type Pending } from "./decide.js";
import { buildPlan } from "./plan.js";
import { pendingFrom } from "./state.js";

export interface ReviewSuitOptions {
  /** Where to stage from; the library by default. */
  source?: StageSource;
  /** --yes: approves new non-red items (never changed ones). */
  yes?: boolean;
  /** Whether a human can answer; defaults to whether stdin is a TTY. */
  interactive?: boolean;
  confirm?: (p: Pending) => Promise<boolean>;
  print?: (l: string) => void;
  resolver?: IntegrityResolver;
  /** --allow-young-deps */
  allowYoungDeps?: boolean;
}

export interface ReviewOutcome {
  state: "current" | "updated";
  snapshot: SnapshotRef;
  inactive: { key: string; reason: string }[];
  warnings: string[];
  /** The lock entry's revision after this review. */
  revision: number;
}

/** The suit was refused: the lock and the previous snapshot are unchanged. */
export class RejectedRestrictionError extends Error {
  readonly keys: string[];
  constructor(refused: { key: string; reason: string }[]) {
    super(
      `suit refused; the lock and the previous snapshot are unchanged:\n  ${refused.map((r) => `${r.key}: ${r.reason}`).join("\n  ")}`,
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

/** The digest `publishSnapshot` would give `body` with the trees in `keep`. */
function digestFor(stage: Stage, body: SnapshotBody, keep: string[]): string {
  const trees: Record<string, string> = Object.create(null);
  for (const key of [...new Set(keep)].sort()) trees[key] = stage.trees[key].hash;
  return digestOf({ body, trees });
}

/** True when the snapshot loads and verifies; a missing or tampered one is republished (or refused there). */
function snapshotIntact(ref: SnapshotRef): boolean {
  try {
    loadSnapshot(ref);
    return true;
  } catch (err) {
    if (err instanceof SnapshotTamperError) return false;
    throw err;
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
  const stage = await stageSuit(
    name,
    opts.source ?? { kind: "library" },
    origin.kind,
    resolver,
    opts.allowYoungDeps === undefined ? {} : { allowYoungDeps: opts.allowYoungDeps },
  );
  let consumed = false;
  try {
    const warnings = [...stage.warnings];

    // C10: a restriction the stage holds inactive refuses the suit.
    const blocked = stage.inactive.filter((i) => i.required === true || i.key.startsWith("x:"));
    if (blocked.length > 0) throw new RejectedRestrictionError(blocked.map((i) => ({ key: i.key, reason: i.reason })));

    // 3. Plan, and what is pending against the lock.
    const items = buildPlan(stage);
    const pending = pendingFrom(items, entry);

    // 4. Nothing pending and the snapshot already holds exactly this: current.
    if (pending.length === 0 && entry?.snapshot !== undefined && entry.sourceManifestHash === stage.sourceManifestHash) {
      const { body, keep } = approvedBody(stage, []);
      if (digestFor(stage, body, keep) === entry.snapshot.digest && snapshotIntact(entry.snapshot)) {
        consumed = true;
        discardStage(stage);
        return { state: "current", snapshot: entry.snapshot, inactive: publicInactive(body.inactive), warnings, revision: entry.revision };
      }
    }

    // 5. Decide, one item at a time.
    const decideOpts: DecideOptions = { origin: origin.kind };
    if (opts.yes !== undefined) decideOpts.yes = opts.yes;
    if (opts.interactive !== undefined) decideOpts.interactive = opts.interactive;
    if (opts.confirm !== undefined) decideOpts.confirm = opts.confirm;
    if (opts.print !== undefined) decideOpts.print = opts.print;
    const decisions = await decide(pending, decideOpts);

    // 6. A rejected restriction, or a rejected manifest item (ruling 19b), refuses the suit.
    const refused = decisions.filter((d) => !d.approved && (d.item.restriction || d.item.type === "manifest"));
    if (refused.length > 0) {
      throw new RejectedRestrictionError(
        refused.map((d) => ({ key: d.item.key, reason: d.state === "removed" ? "removal not approved" : NOT_APPROVED })),
      );
    }

    // 7. The approved body. Only live items reach here rejected (removals of optional items are approved).
    const rejected = decisions.filter((d) => !d.approved && d.state !== "removed").map((d) => d.item.key);
    const { body, keep } = approvedBody(stage, rejected);

    // 8. Publish; this consumes the stage whatever happens.
    consumed = true;
    const snapshot = publishSnapshot(stage, body, keep);

    // 9. Commit: pins for every kept item, the new approvals stamped now.
    const now = new Date().toISOString();
    const fresh = new Map(decisions.filter((d) => d.approved && d.state !== "removed").map((d) => [d.item.key, d]));
    const off = new Set(rejected);
    const pins: Record<string, PinnedItem> = Object.create(null);
    for (const item of items) {
      if (off.has(item.key)) continue;
      const d = fresh.get(item.key);
      if (d !== undefined) {
        // decide never approves with "refused-noninteractive".
        pins[item.key] = { hash: item.hash, detail: item.detail, restriction: item.restriction, approvedAt: now, via: d.via };
      } else {
        // Not pending, so pinned with this very hash.
        const old = entry !== undefined && Object.prototype.hasOwnProperty.call(entry.items, item.key) ? entry.items[item.key] : undefined;
        if (old === undefined || old.hash !== item.hash) throw new Error(`${item.key}: neither pinned nor decided`);
        pins[item.key] = old;
      }
    }
    const inactive = publicInactive(body.inactive);
    // 10. A LockConflictError propagates: another review won; run again.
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
