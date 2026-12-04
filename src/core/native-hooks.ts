/**
 * Harness-native hooks (`x-<harness>.hooks`): their stable ids, and what a
 * launch may run from them.
 *
 * Identity: each element of a layer's own block gets `<layer>.<n>` at stage,
 * `n` counting the block's elements in sorted event order, then list order
 * (`nativeHookElements`). The ids are stored in the snapshot (`xHookIds`)
 * and carried through the layer merge, so a native hook keeps its id in
 * every suit that layers it. Its review item is `xhook:<harness>:<id>`; a
 * command inside it is the owner `<item>:<k>` (its dependency records and
 * its launch entry).
 *
 * Only Claude's block runs (Claude settings shape, `{ <Event>: [ { matcher?,
 * hooks: [ … ] } ] }`). Another harness's block is reviewed as text and
 * never launched until its adapter is built. Native hooks are restrictions
 * (C10): anything here that can't be honoured refuses the suit.
 */

import { CLAUDE_EVENTS_VERSION, CLAUDE_NATIVE_EVENTS } from "./adapters/claude/events.js";
import { ManifestError, type Harness } from "./manifest/types.js";

export interface NativeHookCommand {
  /** `xhook:claude:<layer>.<n>` */
  item: string;
  /** `<item>:<k>` */
  owner: string;
  event: string;
  matcher?: string;
  command: string;
  timeout?: number;
}

export interface NativeHookElement {
  /** The event key; absent for a block written as a plain list. */
  event?: string;
  el: unknown;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

const has = (o: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * The elements of a `hooks` block, in id order: a mapping's events sorted,
 * each list in order (an event whose value isn't a list has no elements; it
 * stays passthrough settings); a plain list in order. Anything else: none.
 */
export function nativeHookElements(hooks: unknown): NativeHookElement[] {
  if (Array.isArray(hooks)) return hooks.map((el) => ({ el }));
  if (!isPlainObject(hooks)) return [];
  const out: NativeHookElement[] = [];
  for (const event of Object.keys(hooks).sort()) {
    const list = hooks[event];
    if (Array.isArray(list)) for (const el of list) out.push({ event, el });
  }
  return out;
}

/** `<layer>.<n>` for each element of `layer`'s own `hooks` block. */
export function nativeHookIds(layer: string, hooks: unknown): string[] {
  return nativeHookElements(hooks).map((_e, n) => `${layer}.${n}`);
}

/** The layer an id `<layer>.<n>` was given in. */
export function layerOfNativeId(id: string): string {
  return id.slice(0, id.lastIndexOf("."));
}

/** The review item key of a native hook. */
export const nativeItem = (harness: Harness, id: string): string => `xhook:${harness}:${id}`;

/** The harness an `xhook:<harness>:…` key (item or owner) belongs to. */
export const harnessOfNative = (key: string): string => key.split(":")[1] ?? "";

/** Why another harness's native hook never runs here. */
export const foreignReason = (harness: Harness): string => `can't run yet: the ${harness} adapter isn't built`;

export const CLAUDEMD_NEEDS_MIGRATE = "claudemd fragments come in through 'suit migrate', which turns them into rules";

const unsupportedType = (t: string): string => `x-claude hook type '${t}' isn't supported yet`;

/**
 * Reads one harness's `hooks` block, `ids` parallel to its elements. Claude:
 * each `command` hook is a command (an owner with a launch entry); `prompt`
 * and `agent` hooks are reviewed as text only; an element holding none of
 * the former is `opaque`. An element with an event Claude doesn't have, an
 * unsupported or malformed hook, is `refused` (with all its commands).
 * Another harness: every element is `opaque`.
 */
export function readNativeHooks(
  harness: Harness,
  hooks: unknown,
  ids: string[],
): { commands: NativeHookCommand[]; opaque: string[]; refused: { item: string; reason: string }[] } {
  const elements = nativeHookElements(hooks);
  if (ids.length !== elements.length) {
    throw new Error(`x-${harness}.hooks: ${ids.length} ids for ${elements.length} native hooks`);
  }
  const commands: NativeHookCommand[] = [];
  const opaque: string[] = [];
  const refused: { item: string; reason: string }[] = [];
  elements.forEach(({ event, el }, n) => {
    const item = nativeItem(harness, ids[n]);
    if (harness !== "claude") {
      opaque.push(item);
      return;
    }
    const refuse = (reason: string): void => {
      refused.push({ item, reason });
    };
    if (event === undefined) return refuse("x-claude hooks must map each event to a list of hook groups");
    if (!CLAUDE_NATIVE_EVENTS.includes(event)) return refuse(`'${event}' isn't a Claude hook event on ${CLAUDE_EVENTS_VERSION}`);
    if (!isPlainObject(el) || !Array.isArray(el.hooks)) return refuse("a hook group must be a mapping with a 'hooks' list");
    let matcher: string | undefined;
    if (has(el, "matcher")) {
      if (typeof el.matcher !== "string") return refuse("a hook group's 'matcher' must be a string");
      matcher = el.matcher;
    }
    const mine: NativeHookCommand[] = [];
    for (let k = 0; k < el.hooks.length; k++) {
      const h: unknown = el.hooks[k];
      if (!isPlainObject(h) || typeof h.type !== "string") return refuse("each hook must be a mapping with a 'type'");
      if (h.type === "prompt" || h.type === "agent") continue;
      if (h.type !== "command") return refuse(unsupportedType(h.type));
      if (typeof h.command !== "string" || h.command.trim() === "") return refuse("a command hook needs a non-empty 'command'");
      // Only the command line is reviewed for dependencies and rewritten for launch.
      if (has(h, "args")) return refuse("x-claude hook 'args' isn't supported yet; put the arguments in 'command'");
      const c: NativeHookCommand = { item, owner: `${item}:${k}`, event, command: h.command };
      if (matcher !== undefined) c.matcher = matcher;
      if (has(h, "timeout")) {
        if (typeof h.timeout !== "number" || !Number.isFinite(h.timeout) || h.timeout <= 0) {
          return refuse("a hook's 'timeout' must be a positive number of seconds");
        }
        c.timeout = h.timeout;
      }
      mine.push(c);
    }
    if (mine.length === 0) opaque.push(item);
    commands.push(...mine);
  });
  return { commands, opaque, refused };
}

/**
 * A v1 flat hook list (`{ event, matcher?, command, timeout? }`) as Claude
 * settings groups, order kept, one group per entry. A malformed entry is a
 * `ManifestError` naming its index.
 */
export function groupV1Hooks(list: unknown, file: string): Record<string, unknown[]> {
  if (!Array.isArray(list)) throw new ManifestError(file, "components.hooks", "components.hooks must be a list of hooks");
  const out: Record<string, unknown[]> = Object.create(null);
  list.forEach((entry, i) => {
    const at = `components.hooks[${i}]`;
    if (!isPlainObject(entry)) throw new ManifestError(file, at, `${at} must be a mapping`);
    for (const key of Object.keys(entry)) {
      if (!["event", "matcher", "command", "timeout"].includes(key)) throw new ManifestError(file, `${at}.${key}`, `${at}: unknown field '${key}'`);
    }
    const { event, matcher, command, timeout } = entry;
    if (typeof event !== "string" || event.trim() === "") throw new ManifestError(file, `${at}.event`, `${at}: 'event' must be a non-empty string`);
    if (typeof command !== "string" || command.trim() === "") {
      throw new ManifestError(file, `${at}.command`, `${at}: 'command' must be a non-empty string`);
    }
    if (has(entry, "matcher") && typeof matcher !== "string") throw new ManifestError(file, `${at}.matcher`, `${at}: 'matcher' must be a string`);
    if (has(entry, "timeout") && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) {
      throw new ManifestError(file, `${at}.timeout`, `${at}: 'timeout' must be a positive number of seconds`);
    }
    const hook: Record<string, unknown> = { type: "command", command };
    if (has(entry, "timeout")) hook.timeout = timeout;
    const group: Record<string, unknown> = {};
    if (has(entry, "matcher")) group.matcher = matcher;
    group.hooks = [hook];
    (has(out, event) ? out[event] : (out[event] = [])).push(group);
  });
  return out;
}
