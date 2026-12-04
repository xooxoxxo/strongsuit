/**
 * Inspecting a suit without deciding anything (milestone 2 Task 7a): what a
 * review would find pending, split the way `decide` would treat it. The
 * `suit run` path (Task 14) takes `reviewed` from here before anything is
 * written (ruling R4), runs a `contentOnly` review when `content` is
 * non-empty, and asks (or says what is waiting) when `needsConfirm` is.
 *
 * Nothing persistent changes: the stage is made with dependencies in `check`
 * mode (nothing is downloaded) and discarded on every path, and nothing is
 * committed or published.
 */

import { defaultResolver, type IntegrityResolver } from "../deps/resolve.js";
import { lockFilePath } from "../home.js";
import { LockUnreadableError, readLockV2, type SuitLock } from "../lock.js";
import { discardStage, stageSuit } from "../stage.js";
import { isContent, type Pending } from "./decide.js";
import { blockersOf, inactiveLines, planAgainst } from "./review-suit.js";
import { checkingResolver, unholdUnfetched } from "./state.js";

export interface Inspection {
  suit: string;
  origin: "local" | "remote" | "unknown";
  /** The lock has an entry for the suit whose snapshot loads and verifies (ruling R27). */
  reviewed: boolean;
  /** Pending items `decide` approves on its own (`isContent`): what a `contentOnly` review takes. */
  content: Pending[];
  /** Every other pending item: it needs the owner's confirmation. */
  needsConfirm: Pending[];
  /**
   * What would refuse the suit before anything is decided (`blockersOf`: a
   * restriction the stage holds inactive, a refused restriction), as escaped
   * lines (`inactiveLines`); empty when none. A run must not launch past it.
   */
  blocked: string[];
}

/**
 * Stages suit `name` from the library in check mode, plans it against the
 * lock and classifies what is pending like `decide` does; discards the stage.
 * Never commits or prefetches. An owner held only because its package was
 * never fetched is listed as pending (`unholdUnfetched`). Throws
 * `LockUnreadableError` and staging errors.
 */
export async function inspectSuit(name: string, resolver: IntegrityResolver = defaultResolver()): Promise<Inspection> {
  const read = readLockV2();
  if (read.state === "unreadable") throw new LockUnreadableError(lockFilePath(), read.error);
  const entry: SuitLock | undefined =
    read.state === "ok" && Object.prototype.hasOwnProperty.call(read.lock.suits, name) ? read.lock.suits[name] : undefined;
  const origin = entry?.origin.kind ?? "unknown";
  const lockDeps = entry?.deps ?? [];

  const staged = await stageSuit(name, { kind: "library" }, origin, checkingResolver(resolver, lockDeps), { previous: lockDeps });
  try {
    const stage = unholdUnfetched(staged, lockDeps);
    const { items, pending, previous } = planAgainst(stage, entry);
    return {
      suit: name,
      origin,
      reviewed: entry?.snapshot !== undefined && previous.snap !== undefined,
      content: pending.filter((p) => isContent(p, origin)),
      needsConfirm: pending.filter((p) => !isContent(p, origin)),
      blocked: inactiveLines(blockersOf(stage, items, entry)),
    };
  } finally {
    discardStage(staged);
  }
}
