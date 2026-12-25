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
 *   recorded inactive as "not approved", one owner at a time. An owner that
 *   runs something from a dropped tree is dropped with it (its launch
 *   problem as the reason); a required hook that does refuses the suit.
 * - Only an explicit no (`via: "refused"`) is pinned: while the item is
 *   unchanged it stays out without asking again. A refusal for want of a
 *   terminal pins nothing, so the item stays pending. Otherwise the previous
 *   pins, and the pins of owners the stage holds inactive, are carried
 *   forward unchanged, so an unapproved change still shows as changed next
 *   time (`--yes` can't approve it).
 * - A review that would change nothing returns `current` without committing.
 * - `answer` (`suit review --answer`) takes the owner's yes/no from an app
 *   instead of asking: only against the plan `planStaged` makes of this very
 *   stage (its fingerprint) and one boolean for every waiting item.
 * - `contentOnly` (the `suit run` path, Task 14) stages in check mode, so it
 *   never downloads a new package, and decides only the `content` class
 *   (`isContent`). The one fetch it makes is a repair (ruling R30): an
 *   owner whose packages all have pinned lock records, one of whose copies
 *   no longer verifies, is fetched again at the recorded versions; a
 *   different dependency set unpins it (`CLOSURE_CHANGED`), so it stays out.
 *   Every other pending item keeps its pin and its approved definition from
 *   the previous snapshot; a new owner stays out, inactive `WAITING`.
 *
 * Replaces legacy `up.ts` `reviewSuit` and the delta review in `sync.ts`.
 * An entry without pins no longer counts as "trusted local": only the lock's
 * recorded origin does, and a missing or unreadable lock never does.
 */

import fs from "node:fs";
import path from "node:path";
import type { DepRecord } from "../deps/detect.js";
import { defaultResolver, type IntegrityResolver } from "../deps/resolve.js";
import { canonicalJson } from "../hash.js";
import { lockFilePath } from "../home.js";
import { launchProblem, type LaunchTarget } from "../launch-rules.js";
import { commitSuitLock, LockUnreadableError, readLockV2, type Origin, type PinnedItem, type SuitLock } from "../lock.js";
import type { Permissions } from "../manifest/permissions.js";
import type { FileKind, Harness, HookV2, ManifestV2, McpServerV2, ModelSpec } from "../manifest/types.js";
import { harnessOfNative, nativeHookElements, readNativeHooks } from "../native-hooks.js";
import { loadSnapshot, publishSnapshot, snapshotDigest, SnapshotTamperError, type Snapshot } from "../snapshot.js";
import type { SnapshotBody, SnapshotRef } from "../snapshot-types.js";
import { discardStage, stageSuit, type Stage, type StageSource, type StagedTree } from "../stage.js";
import { treeHash, walkTree } from "../tree.js";
import { decide, isContent, type DecideOptions, type DecisionV2, type Pending } from "./decide.js";
import { planStaged } from "./plan-json.js";
import { buildPlan, escapeText, planOfSnapshot, type ReviewItemV2 } from "./plan.js";
import { pendingFrom, repairingResolver, unholdUnfetched } from "./state.js";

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
  /**
   * Decide only the `content` class (files, narrowing permissions, optional
   * removals; `isContent`) and leave every other pending item undecided: its
   * previous pin and its approved definition from the previous snapshot are
   * carried into the new one, and a pending new owner stays out, inactive
   * `WAITING`. Stages in check mode: nothing is downloaded. Throws when an
   * item has to be carried but the previous snapshot doesn't load.
   */
  contentOnly?: boolean;
  /**
   * `suit review` (ruling R29): an unchanged item the owner refused before
   * is pending again (`refusedBefore`), so a mistaken no can be undone.
   * `suit run` never sets it.
   */
  reconsiderRefused?: boolean;
  /**
   * The owner's answers to a `--plan`, in place of prompts. Nothing is printed;
   * the outcome, refusals and errors are unscrubbed (`suitScrubber`). Refused items are
   * asked again, as `suit review` does. Can't be combined with `yes`,
   * `contentOnly`, `update` or `allowYoungDeps`; `confirm` and
   * `confirmBatch` are never called.
   */
  answer?: ReviewAnswer;
}

export interface ReviewAnswer {
  /** The plan's fingerprint. */
  fingerprint: string;
  /** One boolean per waiting item, by key; only `true` approves. */
  answers: Record<string, boolean>;
}

/** What is being reviewed is no longer what the answers were given for. */
export class PlanChangedError extends Error {
  constructor() {
    super("what waits for approval has changed since it was listed; nothing was approved: list it again");
    this.name = "PlanChangedError";
  }
}

/** Why a `contentOnly` review leaves a new owner out. */
export const WAITING = "waiting for your approval";

export interface ReviewOutcome {
  state: "current" | "updated";
  snapshot: SnapshotRef;
  inactive: { key: string; reason: string }[];
  warnings: string[];
  /** The lock entry's revision after this review. */
  revision: number;
  /** With `answer`: the keys answered yes. */
  approved?: string[];
}

/**
 * Inactive owners (or refused keys) as lines to print: `<key>: <reason>`,
 * both through `escapeText`, since either can carry manifest text.
 */
export function inactiveLines(list: { key: string; reason: string }[]): string[] {
  return list.map((i) => `${escapeText(i.key)}: ${escapeText(i.reason)}`);
}

/**
 * The suit was refused: the lock and the previous snapshot are unchanged.
 * `keys` are raw (escape them before printing); `lines` and the message are
 * escaped (`inactiveLines`).
 */
export class RejectedRestrictionError extends Error {
  readonly keys: string[];
  readonly lines: string[];
  /** Each refused key with why, both raw. */
  readonly refused: { key: string; reason: string }[];
  constructor(refused: { key: string; reason: string }[]) {
    const lines = inactiveLines(refused);
    super(`suit refused; the lock and the previous snapshot are unchanged:\n  ${lines.join("\n  ")}`);
    this.name = "RejectedRestrictionError";
    this.keys = refused.map((r) => r.key);
    this.lines = lines;
    this.refused = refused;
  }
}

/**
 * A `contentOnly` review can't carry a layer's native hooks: its previous
 * snapshot's block has no stored hook ids (ruling R33). The suit needs a
 * full review (`suit review`); nothing changed.
 */
export class NativeHooksNeedReviewError extends RejectedRestrictionError {
  constructor(refused: { key: string; reason: string }[]) {
    super(refused);
    this.name = "NativeHooksNeedReviewError";
  }
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];
const NOT_APPROVED = "not approved";

type BodyInactive = SnapshotBody["inactive"][number];

/** A carried x-block (`x:<harness>`): the previous snapshot's block and its native hook ids; none when it had none. */
interface XCarry {
  block?: Record<string, unknown>;
  ids?: string[];
}

/** The `settings` fields a carried `settings` item restores. */
type SettingsFields = Pick<ManifestV2, "inherit" | "gateway" | "control_server" | "auto_swap">;
const SETTINGS_FIELDS = ["inherit", "gateway", "control_server", "auto_swap"] as const;

/**
 * The approved body: the staged manifest without every owner in `off` or
 * held inactive by the stage, `hookIds` filtered by the same indices (order
 * kept), deps of kept owners only, and the stage's inactive list plus `off`.
 * `keep` names the trees to publish.
 *
 * `carry` (the `contentOnly` path) maps an item key to its previous approved
 * definition, which replaces the staged one: `mcp:<n>` a server, `hook:<id>`
 * a hook (already in `stage.manifest.hooks`), `x:<harness>` a whole x-block
 * with its native hook ids (`XCarry`; no block: none), `permissions`, `settings` (its fields) and `manifest`
 * (`extends` and `model`). A carried owner (a native command of a carried
 * x-block included) takes its records from `previousDeps`, and is never left
 * out for the stage's reason. The records of every native command kept go
 * into the body with the other owners'. A carried file
 * is a key whose staged tree was already put back (`restoreTree`).
 */
function approvedBody(
  stage: Stage,
  off: BodyInactive[],
  carry: Map<string, unknown> = new Map(),
  previousDeps: DepRecord[] = [],
): { body: SnapshotBody; keep: string[] } {
  const src = stage.manifest;
  const stageOff = stage.inactive.filter((i) => !carry.has(i.key));
  const gone = new Set([...off.map((o) => o.key), ...stageOff.map((i) => i.key)]);
  const manifest: ManifestV2 = { ...src };
  for (const kind of FILE_KINDS) manifest[kind] = src[kind].filter((n) => !gone.has(`${kind}:${n}`));
  const mcp: ManifestV2["mcp"] = Object.create(null);
  for (const n of Object.keys(src.mcp)) {
    const key = `mcp:${n}`;
    if (!gone.has(key)) mcp[n] = carry.has(key) ? (carry.get(key) as McpServerV2) : src.mcp[n];
  }
  // A carried server the stage took out of its manifest (a literal secret).
  for (const [key, value] of carry) if (key.startsWith("mcp:") && !Object.hasOwn(mcp, key.slice("mcp:".length))) mcp[key.slice("mcp:".length)] = value as McpServerV2;
  manifest.mcp = mcp;
  const keptHooks = src.hooks.map((_h, i) => i).filter((i) => !gone.has(`hook:${stage.hookIds[i]}`));
  const hookIds = keptHooks.map((i) => stage.hookIds[i]);
  manifest.hooks = keptHooks.map((i) => {
    const key = `hook:${stage.hookIds[i]}`;
    return carry.has(key) ? (carry.get(key) as HookV2) : src.hooks[i];
  });

  const x: ManifestV2["x"] = { ...src.x };
  const xHookIds: SnapshotBody["xHookIds"] = { ...stage.xHookIds };
  for (const [key, value] of carry) {
    if (!key.startsWith("x:")) continue;
    const h = key.slice("x:".length) as Harness;
    const was = value as XCarry;
    if (was.block === undefined) delete x[h];
    else x[h] = was.block;
    if (was.ids === undefined) delete xHookIds[h];
    else xHookIds[h] = was.ids;
  }
  for (const h of Object.keys(xHookIds) as Harness[]) if (x[h] === undefined || !Object.hasOwn(x[h], "hooks")) delete xHookIds[h];
  manifest.x = x;
  if (carry.has("permissions")) manifest.permissions = carry.get("permissions") as Permissions;
  if (carry.has("settings")) {
    const was = carry.get("settings") as SettingsFields;
    for (const f of SETTINGS_FIELDS) delete manifest[f];
    for (const f of SETTINGS_FIELDS) if (was[f] !== undefined) Object.assign(manifest, { [f]: was[f] });
  }
  if (carry.has("manifest")) {
    const was = carry.get("manifest") as { extends: string[]; model?: ModelSpec };
    manifest.extends = was.extends;
    delete manifest.model;
    if (was.model !== undefined) manifest.model = was.model;
  }

  const owners = new Set([...Object.keys(mcp).map((n) => `mcp:${n}`), ...hookIds.map((id) => `hook:${id}`)]);
  for (const h of Object.keys(xHookIds) as Harness[]) {
    for (const c of readNativeHooks(h, x[h]!.hooks, xHookIds[h]!).commands) owners.add(c.owner);
  }
  // A native command is carried with its whole x-block.
  const carried = (owner: string): boolean => carry.has(owner.startsWith("xhook:") ? `x:${harnessOfNative(owner)}` : owner);
  const deps = [
    ...stage.deps.filter((d) => owners.has(d.owner) && !carried(d.owner)),
    ...previousDeps.filter((d) => owners.has(d.owner) && carried(d.owner)),
  ];
  const inactive: BodyInactive[] = stageOff.map((i) =>
    i.required === undefined ? { key: i.key, reason: i.reason } : { key: i.key, reason: i.reason, required: i.required },
  );
  inactive.push(...off);
  const keep: string[] = [];
  for (const kind of FILE_KINDS) for (const n of manifest[kind]) if (Object.hasOwn(stage.trees, `${kind}:${n}`)) keep.push(`${kind}:${n}`);
  return { body: { manifest, hookIds, xHookIds, deps, inactive, sourceManifestHash: stage.sourceManifestHash }, keep };
}

/**
 * `key` left out as `reason`. A hook not approved or turned off is an
 * optional one (a required one refuses the suit instead); a hook left out
 * `WAITING` may be required, which `required` says. A native hook
 * (`xhook:`) is a restriction: always required.
 */
function leftOut(key: string, reason: string, required = false): BodyInactive {
  if (key.startsWith("xhook:")) return { key, reason, required: true };
  return key.startsWith("hook:") ? { key, reason, required } : { key, reason };
}

/**
 * What refuses the suit before anything is decided, as `{ key, reason }`: a
 * restriction the stage holds inactive (C10: a required hook, an `x-`
 * block or a native hook), and a refused pin on a restriction or `manifest` item whose bytes
 * are unchanged (only a hand-edited lock holds one). Shared by `reviewSuit`
 * (which throws `RejectedRestrictionError`) and `inspectSuit` (which reports it).
 */
export function blockersOf(
  stage: Stage,
  items: ReviewItemV2[],
  entry: SuitLock | undefined,
  reconsiderRefused = false,
): { key: string; reason: string }[] {
  const out = stage.inactive.filter((i) => i.required === true || i.key.startsWith("x:") || i.key.startsWith("xhook:")).map((i) => ({ key: i.key, reason: i.reason }));
  if (reconsiderRefused) return out;
  for (const i of items) {
    const pin = entry !== undefined && Object.prototype.hasOwnProperty.call(entry.items, i.key) ? entry.items[i.key] : undefined;
    if (pin?.via === "refused" && pin.hash === i.hash && (i.restriction || i.type === "manifest")) out.push({ key: i.key, reason: NOT_APPROVED });
  }
  return out;
}

/**
 * The kept owners of `body` that can't launch with only the trees in `keep`
 * (`launchProblem`): one that runs a program, or uses a path or a cwd, in a
 * tree that was left out.
 */
function launchFailures(body: SnapshotBody, keep: string[]): { key: string; reason: string; required: boolean }[] {
  const out: { key: string; reason: string; required: boolean }[] = [];
  const m = body.manifest;
  const depsOf = (owner: string): DepRecord[] => body.deps.filter((d) => d.owner === owner);
  for (const n of Object.keys(m.mcp)) {
    const key = `mcp:${n}`;
    const problem = launchProblem(key, { server: m.mcp[n] }, depsOf(key), keep);
    if (problem !== undefined) out.push({ key, reason: problem, required: false });
  }
  m.hooks.forEach((h, i) => {
    const key = `hook:${body.hookIds[i]}`;
    const problem = launchProblem(key, { hook: h.command }, depsOf(key), keep);
    if (problem !== undefined) out.push({ key, reason: problem, required: !h.optional });
  });
  return out;
}

/**
 * Puts the previous snapshot's tree `from` back into the stage in place of
 * the staged one for `key`, copied under `<stage>/carried/` (the published
 * layout keeps the basename). Its hash must come out as the snapshot's.
 */
function restoreTree(stage: Stage, key: string, from: Snapshot["trees"][string]): void {
  const single = fs.lstatSync(from.root).isFile();
  const entries = walkTree(from.root, single ? { logicalName: path.basename(from.root) } : {});
  const kindDir = path.join(stage.dir, "carried", from.kind);
  fs.mkdirSync(kindDir, { recursive: true });
  const dest = path.join(kindDir, path.basename(from.root));
  const copyFile = (a: string, b: string, mode: string | undefined): void => {
    fs.copyFileSync(a, b);
    fs.chmodSync(b, mode === "755" ? 0o755 : 0o644);
  };
  if (single) copyFile(from.root, dest, entries[0]?.mode);
  else {
    fs.mkdirSync(dest);
    for (const e of entries) {
      const to = path.join(dest, ...e.path.split("/"));
      if (e.type === "dir") fs.mkdirSync(to);
      else if (e.type === "symlink") fs.symlinkSync(fs.readlinkSync(path.join(from.root, ...e.path.split("/"))), to);
      else copyFile(path.join(from.root, ...e.path.split("/")), to, e.mode);
    }
  }
  const copied = walkTree(dest, single ? { logicalName: path.basename(dest) } : {});
  if (treeHash(copied) !== from.hash) throw new Error(`${key}: the previous snapshot's tree didn't copy back unchanged`);
  const tree: StagedTree = { kind: from.kind, name: from.name, root: dest, entries: copied, hash: from.hash };
  stage.trees[key] = tree;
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
export interface Previous {
  /** Its plan by item key: the approved details (the lock holds hashes only, D7). */
  plan: Map<string, ReviewItemV2>;
  /**
   * Its permissions, which `decide` compares a permissions change with (D6):
   * `{}` when there was no snapshot, undefined when it doesn't load and
   * verify (then no change counts as narrowing).
   */
  permissions: Permissions | undefined;
  /** The snapshot itself; undefined when there was none or it doesn't load. */
  snap?: Snapshot;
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
    return { plan: new Map(planOfSnapshot(snap).map((i) => [i.key, i])), permissions: snap.body.manifest.permissions, snap };
  } catch (err) {
    const why = err instanceof SnapshotTamperError ? "doesn't verify" : "can't be read";
    const msg = err instanceof Error ? err.message : String(err);
    return { plan: new Map(), permissions: undefined, warning: `the previous snapshot ${why} (${escapeText(msg)}); its details are unknown` };
  }
}

const publicInactive = (list: BodyInactive[]): { key: string; reason: string }[] => list.map((i) => ({ key: i.key, reason: i.reason }));

/** What a review or an inspection plans against the lock entry. */
export interface Planned {
  items: ReviewItemV2[];
  /** Owners the stage holds inactive: still listed, their pins carried. */
  held: string[];
  pending: Pending[];
  previous: Previous;
}

/**
 * Whether left-out `key` could be published by this review: the stage doesn't
 * hold it inactive, and it needs no tree that stays refused. Asking about
 * one that can't return would ask again on every launch.
 */
function canReturn(stage: Stage, entry: SuitLock, items: ReviewItemV2[], key: string, reconsiderRefused: boolean): boolean {
  if (stage.inactive.some((i) => i.key === key)) return false;
  const refused = (i: ReviewItemV2): boolean => entry.items[i.key]?.via === "refused" && entry.items[i.key].hash === i.hash;
  const trees = items.filter((i) => i.type === "file" && (reconsiderRefused || !refused(i))).map((i) => i.key);
  const m = stage.manifest;
  const at = key.startsWith("hook:") ? stage.hookIds.indexOf(key.slice("hook:".length)) : -1;
  const name = key.startsWith("mcp:") ? key.slice("mcp:".length) : undefined;
  const target: LaunchTarget | undefined =
    at !== -1 ? { hook: m.hooks[at].command } : name !== undefined && Object.hasOwn(m.mcp, name) ? { server: m.mcp[name] } : undefined;
  return target === undefined || launchProblem(key, target, stage.deps.filter((d) => d.owner === key), trees) === undefined;
}

/**
 * Plans `stage` and lists what is pending against `entry` (`pendingFrom`),
 * with the previous snapshot's details, and its permissions on a live
 * permissions change (D6). Shared by `reviewSuit` and `inspectSuit`.
 * `reconsiderRefused`: see `ReviewSuitOptions`. Left-out items are pending
 * (`leftOutBefore`) when this review could publish them again; `listAll`
 * (`--plan` and `--answer`) also lists those it couldn't.
 */
export function planAgainst(stage: Stage, entry: SuitLock | undefined, reconsiderRefused = false, listAll = false): Planned {
  const items = buildPlan(stage);
  const held = stage.inactive.map((i) => i.key);
  const previous = previousOf(entry);
  const listed = pendingFrom(items, entry, held, previous.plan, { reconsiderRefused, listLeftOut: true });
  const pending = listAll ? listed : listed.filter((p) => p.leftOutBefore !== true || p.state === "changed" || canReturn(stage, entry!, items, p.item.key, reconsiderRefused));
  const perms = pending.find((p) => p.item.type === "permissions" && p.state !== "removed");
  if (perms !== undefined && previous.permissions !== undefined) perms.previousPermissions = previous.permissions;
  return { items, held, pending, previous };
}

/** What a `contentOnly` review keeps as it was. */
interface Kept {
  /** Key → previous approved definition, for `approvedBody`. */
  carry: Map<string, unknown>;
  /** New owners left out, inactive `WAITING`. */
  waiting: string[];
  /** Removed restrictions kept: their pins stay. */
  keptRemoved: string[];
  /** Every undecided key: one without a pin gets none. */
  undecided: Set<string>;
}

const WHOLE_KEYS = new Set(["permissions", "settings", "manifest"]);

/**
 * The `contentOnly` rule for each undecided pending item, and for each owner
 * the stage holds inactive: an item approved before (pinned, and the
 * previous snapshot has it with the pinned hash) keeps that definition; a
 * whole-suit item (`permissions`, `settings`, `manifest`, an x-block or a
 * native hook) keeps the previous snapshot's value (none when it had none;
 * a block whose native hooks have no stored ids refuses the suit instead);
 * anything else stays out, `WAITING`. Puts carried trees and removed hooks
 * back into `stage`. Throws when the previous snapshot doesn't load, since
 * nothing approved can then be carried (restrictions fail closed).
 */
function keepUndecided(stage: Stage, undecided: Pending[], held: string[], entry: SuitLock | undefined, previous: Previous): Kept {
  const kept: Kept = { carry: new Map(), waiting: [], keptRemoved: [], undecided: new Set(undecided.map((p) => p.item.key)) };
  if (undecided.length === 0 && held.length === 0) return kept;
  const snap = previous.snap;
  if (entry?.snapshot !== undefined && snap === undefined && undecided.length > 0) {
    throw new Error(`can't keep the approved definitions: ${previous.warning ?? "the previous snapshot doesn't load"}; run suit review`);
  }
  const pin = (key: string): PinnedItem | undefined =>
    entry !== undefined && Object.prototype.hasOwnProperty.call(entry.items, key) ? entry.items[key] : undefined;
  const approvedBefore = (key: string): boolean => {
    const p = pin(key);
    const was = previous.plan.get(key);
    return snap !== undefined && p !== undefined && p.via !== "refused" && was !== undefined && was.hash === p.hash;
  };
  const m = snap?.body.manifest;
  const carryOwner = (key: string): void => {
    const s = snap!;
    const colon = key.indexOf(":");
    const kind = key.slice(0, colon);
    const name = key.slice(colon + 1);
    if (kind === "mcp") kept.carry.set(key, s.body.manifest.mcp[name]);
    else if (kind === "hook") {
      const def = s.body.manifest.hooks[s.body.hookIds.indexOf(name)];
      kept.carry.set(key, def);
      // A removed hook goes back where approvedBody looks for it, at its
      // approved place: before the next approved hook the stage still has,
      // else after the previous one, else last.
      if (!stage.hookIds.includes(name)) {
        const order = s.body.hookIds;
        const at = order.indexOf(name);
        const next = order.slice(at + 1).find((id) => stage.hookIds.includes(id));
        const prev = order.slice(0, at).reverse().find((id) => stage.hookIds.includes(id));
        const pos = next !== undefined ? stage.hookIds.indexOf(next) : prev !== undefined ? stage.hookIds.indexOf(prev) + 1 : stage.hookIds.length;
        stage.manifest.hooks.splice(pos, 0, def);
        stage.hookIds.splice(pos, 0, name);
      }
    } else {
      kept.carry.set(key, undefined);
      restoreTree(stage, key, s.trees[key]);
    }
  };

  for (const p of undecided) {
    const { key, type } = p.item;
    if (WHOLE_KEYS.has(type) || type === "x" || type === "xhook") {
      if (p.state === "removed") kept.keptRemoved.push(key);
      const at = type === "x" || type === "xhook" ? `x:${key.split(":")[1]}` : key;
      if (kept.carry.has(at)) continue;
      if (type === "permissions") kept.carry.set(at, m?.permissions ?? {});
      else if (type === "settings") {
        const was: SettingsFields = {};
        for (const f of SETTINGS_FIELDS) if (m?.[f] !== undefined) Object.assign(was, { [f]: m[f] });
        kept.carry.set(at, was);
      } else if (type === "manifest") kept.carry.set(at, m?.model === undefined ? { extends: m?.extends ?? [] } : { extends: m.extends, model: m.model });
      else {
        // The whole block, with the native hook ids it was approved with (`xhook:<harness>:…` keys name the harness).
        const h = at.slice("x:".length) as Harness;
        const was: XCarry = {};
        if (m?.x[h] !== undefined) was.block = m.x[h];
        const ids = snap?.body.xHookIds?.[h];
        if (ids !== undefined) was.ids = ids;
        else if (was.block !== undefined && nativeHookElements(was.block.hooks).length > 0) {
          // Its native hooks predate hook ids: carrying them would launch commands no dependency
          // review saw, and dropping them would drop approved restrictions. Refuse (fail closed).
          throw new NativeHooksNeedReviewError([{ key: at, reason: `review suit '${stage.suit}' again: its native hooks predate hook ids` }]);
        }
        kept.carry.set(at, was);
      }
      continue;
    }
    if (approvedBefore(key)) {
      carryOwner(key);
      if (p.state === "removed") kept.keptRemoved.push(key);
    } else if (p.item.restriction && pin(key) !== undefined) {
      // A required hook approved before but not found as approved: never dropped.
      throw new Error(`${escapeText(key)}: its approved definition isn't in the previous snapshot; run suit review`);
    } else if (p.state !== "removed") {
      kept.waiting.push(key);
    }
  }
  for (const key of held) if (!kept.carry.has(key) && approvedBefore(key)) carryOwner(key);
  return kept;
}

/**
 * The decisions of an answered review, in `pending` order: the owner's answer
 * for each item `planStaged` lists as waiting, and `decide`'s own approval for
 * the rest. Throws `PlanChangedError` when the answers were given for another
 * plan, and an `Error` for a missing, unknown or non-boolean answer.
 */
async function answeredDecisions(
  stage: Stage,
  entry: SuitLock | undefined,
  pending: Pending[],
  answer: ReviewAnswer,
): Promise<(DecisionV2 & { from?: "app" })[]> {
  const plan = planStaged(stage, entry);
  if (answer.fingerprint !== plan.fingerprint) throw new PlanChangedError();

  const waiting = new Set(plan.waiting.map((e) => e.key));
  const given = new Map(Object.entries(answer.answers));
  const unknown = [...given.keys()].filter((k) => !waiting.has(k));
  if (unknown.length > 0) throw new Error(`nothing waits for an answer to: ${unknown.join(", ")}`);
  const missing = [...waiting.keys()].filter((k) => !given.has(k));
  if (missing.length > 0) throw new Error(`no answer for: ${missing.join(", ")}`);
  const invalid = [...given].filter(([, v]) => typeof v !== "boolean").map(([k]) => k);
  if (invalid.length > 0) throw new Error(`an answer must be true or false: ${invalid.join(", ")}`);
  // The rest is what `decide` takes without asking; with no terminal it can ask nothing.
  const automatic = new Set(plan.automatic.map((e) => e.key));
  const rest = pending.filter((p) => !waiting.has(p.item.key));
  const stray = rest.find((p) => !automatic.has(p.item.key));
  if (stray !== undefined) throw new Error(`${stray.item.key}: neither listed as waiting nor as automatic`);
  // `decide` prints what it takes, in full and with env values: nothing of it may be written.
  const own = new Map((await decide(rest, { name: stage.suit, origin: stage.origin, interactive: false, print: () => {} })).map((d) => [d.item.key, d]));

  return pending.map((p) => {
    const key = p.item.key;
    if (!waiting.has(key)) return own.get(key)!;
    const approved = given.get(key) === true;
    return { item: p.item, state: p.state, approved, via: approved ? "prompt" : "refused", from: "app" };
  });
}

/**
 * The stage a review plans: from `source` (the library by default) with the
 * downloading resolver (`contentOnly`: check mode, repairs only). D2: the
 * lock's deps go in as `previous`, so a package keeps its recorded pin.
 * Shared by `reviewSuit` and `planReview`, so both see the same bytes.
 */
export function stageForReview(
  name: string,
  entry: SuitLock | undefined,
  opts: Pick<ReviewSuitOptions, "resolver" | "source" | "contentOnly" | "allowYoungDeps" | "update">,
  onDir?: (dir: string) => void,
): Promise<Stage> {
  const resolver = opts.resolver ?? defaultResolver();
  const lockDeps = entry?.deps ?? [];
  const stageOpts: Parameters<typeof stageSuit>[4] = { previous: lockDeps };
  if (opts.allowYoungDeps !== undefined) stageOpts.allowYoungDeps = opts.allowYoungDeps;
  if (opts.update !== undefined) stageOpts.update = opts.update;
  if (onDir !== undefined) stageOpts.onDir = onDir;
  return stageSuit(
    name,
    opts.source ?? { kind: "library" },
    entry?.origin.kind ?? "unknown",
    opts.contentOnly === true ? repairingResolver(resolver, lockDeps) : resolver,
    stageOpts,
  );
}

/**
 * Reviews suit `name` and publishes what was approved. Throws
 * `RejectedRestrictionError` (refused, nothing changed), `LockUnreadableError`
 * (checked first, before staging), staging errors, and `LockConflictError`
 * when another review committed since the lock was read: run it again.
 */
export async function reviewSuit(name: string, opts: ReviewSuitOptions = {}): Promise<ReviewOutcome> {
  const answer = opts.answer;
  if (answer !== undefined && (opts.yes === true || opts.contentOnly === true || opts.update === true || opts.allowYoungDeps === true)) {
    throw new Error("an answer can't be combined with yes, contentOnly, update or allowYoungDeps");
  }
  // 1. The lock, read once.
  const read = readLockV2();
  if (read.state === "unreadable") throw new LockUnreadableError(lockFilePath(), read.error);
  const entry: SuitLock | undefined =
    read.state === "ok" && Object.prototype.hasOwnProperty.call(read.lock.suits, name) ? read.lock.suits[name] : undefined;
  const origin: Origin = entry?.origin ?? { kind: "unknown" };
  const revision = entry?.revision ?? null;
  const contentOnly = opts.contentOnly === true;
  const reconsider = (opts.reconsiderRefused === true || answer !== undefined) && !contentOnly;
  const pinnedBefore = (key: string): PinnedItem | undefined =>
    entry !== undefined && Object.prototype.hasOwnProperty.call(entry.items, key) ? entry.items[key] : undefined;

  // 2. Stage. contentOnly checks dependencies, it never downloads them.
  const lockDeps = entry?.deps ?? [];
  const staged = await stageForReview(name, entry, opts);
  let consumed = false;
  try {
    // An owner held only for want of a download is pending, not broken.
    const stage = contentOnly ? unholdUnfetched(staged, lockDeps) : staged;
    const warnings = [...stage.warnings];

    // 3. Plan, and what is pending against the lock. Owners the stage holds
    // inactive are still listed: their pins are not removed.
    // An answered review asks for what it would publish again, as `--plan` lists it.
    const { items, held, pending, previous } = planAgainst(stage, entry, reconsider, answer !== undefined);
    if (previous.warning !== undefined) warnings.push(previous.warning);

    // C10, and a refused restriction: refused before anything is decided.
    const blocked = blockersOf(stage, items, entry, reconsider);
    if (blocked.length > 0) throw new RejectedRestrictionError(blocked);

    // An explicit no for these very bytes stands: the item stays out, unasked.
    const standing = reconsider ? [] : items.filter((i) => pinnedBefore(i.key)?.via === "refused" && pinnedBefore(i.key)!.hash === i.hash);

    // 4. Decide: one batch for a local suit, one item at a time otherwise
    // (nothing is printed when nothing is pending). contentOnly decides
    // only the content class, which never asks.
    const decideOpts: DecideOptions = { name, origin: origin.kind };
    if (opts.yes !== undefined) decideOpts.yes = opts.yes;
    if (opts.interactive !== undefined) decideOpts.interactive = opts.interactive;
    if (opts.confirm !== undefined) decideOpts.confirm = opts.confirm;
    if (opts.confirmBatch !== undefined) decideOpts.confirmBatch = opts.confirmBatch;
    if (opts.print !== undefined) decideOpts.print = opts.print;
    const deciding = contentOnly ? pending.filter((p) => isContent(p, origin.kind)) : pending;
    const decisions: (DecisionV2 & { from?: "app" })[] =
      answer === undefined ? await decide(deciding, decideOpts) : await answeredDecisions(stage, entry, pending, answer);
    const approved = answer === undefined ? {} : { approved: decisions.filter((d) => d.from === "app" && d.approved).map((d) => d.item.key) };

    // 5. A rejected restriction, or a rejected manifest item (ruling 19b), refuses the suit.
    const refused = decisions.filter((d) => !d.approved && (d.item.restriction || d.item.type === "manifest"));
    if (refused.length > 0) {
      throw new RejectedRestrictionError(
        refused.map((d) => ({ key: d.item.key, reason: d.state === "removed" ? "removal not approved" : NOT_APPROVED })),
      );
    }

    // 6. What contentOnly keeps as it was (no-op otherwise).
    const kept = contentOnly ? keepUndecided(stage, pending.filter((p) => !isContent(p, origin.kind)), held, entry, previous) : undefined;

    // 7. The approved body. Only live items reach here rejected (removals of
    // optional items are approved). Then an owner that needs a tree left
    // out goes too; a required hook that does refuses the suit.
    const off: BodyInactive[] = [
      ...standing.map((i) => leftOut(i.key, NOT_APPROVED)),
      ...decisions.filter((d) => !d.approved && d.state !== "removed").map((d) => leftOut(d.item.key, NOT_APPROVED)),
      ...(kept?.waiting ?? []).map((k) => {
        const at = k.startsWith("hook:") ? stage.hookIds.indexOf(k.slice("hook:".length)) : -1;
        return leftOut(k, WAITING, at !== -1 && !stage.manifest.hooks[at].optional);
      }),
    ];
    const carry = kept?.carry ?? new Map<string, unknown>();
    const previousDeps = previous.snap?.body.deps ?? [];
    let { body, keep } = approvedBody(stage, off, carry, previousDeps);
    const failing = launchFailures(body, keep);
    const required = failing.filter((f) => f.required);
    if (required.length > 0) throw new RejectedRestrictionError(required.map((f) => ({ key: f.key, reason: f.reason })));
    if (failing.length > 0) {
      off.push(...failing.map((f) => leftOut(f.key, f.reason)));
      ({ body, keep } = approvedBody(stage, off, carry, previousDeps));
    }
    const inactive = publicInactive(body.inactive);

    // 8. Pins: new approvals stamped now, an explicit no pinned as refused;
    // every other pin of a key still listed (unchanged, not approved, held
    // inactive, or kept by contentOnly) carried forward as it was, so --yes
    // can't re-approve drift.
    const now = new Date().toISOString();
    const decided = new Map(decisions.filter((d) => d.state !== "removed").map((d) => [d.item.key, d]));
    const out = new Set(off.map((o) => o.key));
    const pins: Record<string, PinnedItem> = Object.create(null);
    for (const item of items) {
      const d = decided.get(item.key);
      const old = pinnedBefore(item.key);
      if (d !== undefined && (d.approved || d.via === "refused")) {
        pins[item.key] = { hash: item.hash, restriction: item.restriction, approvedAt: now, via: d.via };
        if (d.from !== undefined) pins[item.key].from = d.from;
      } else if (old !== undefined) {
        pins[item.key] = old;
      } else if (!out.has(item.key) && kept?.undecided.has(item.key) !== true) {
        throw new Error(`${item.key}: neither pinned nor decided`);
      }
    }
    // A no is kept even while its item is out of the suit: putting it back
    // must not look like something never refused.
    const refusals = Object.keys(entry?.items ?? {}).filter((k) => !(k in pins) && entry!.items[k].via === "refused");
    for (const key of [...held, ...refusals, ...(kept?.keptRemoved ?? [])]) {
      const old = pinnedBefore(key);
      if (old !== undefined) pins[key] = old;
    }

    // 9. Nothing would change: the snapshot already holds exactly this body,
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
      return { state: "current", snapshot: entry.snapshot, inactive, warnings, revision: entry.revision, ...approved };
    }

    // 10. Publish; this consumes the stage whatever happens.
    consumed = true;
    const snapshot = publishSnapshot(stage, body, keep);

    // 11. Commit. A LockConflictError propagates: another review won; run again.
    const written = commitSuitLock(name, revision, {
      origin,
      sourceManifestHash: stage.sourceManifestHash,
      items: pins,
      deps: body.deps,
      inactive,
      snapshot,
    });
    return { state: "updated", snapshot, inactive, warnings, revision: written, ...approved };
  } catch (err) {
    if (!consumed) {
      try {
        discardStage(staged);
      } catch {
        // Keep the original error.
      }
    }
    throw err;
  }
}
