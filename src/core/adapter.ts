/**
 * The harness adapter contract (plan Task 20): what an adapter reports about
 * its harness (capabilities, ambient inventory), how a built suit is assessed
 * against that, and the compile and validate steps that turn a `CompileInput`
 * into launch arguments and files.
 *
 * Milestone 2's adapters implement this; `assessFromCaps` is their default
 * assessment. The launch contract (`parseArgs`, `invocation`) turns the
 * caller's arguments and a compiled artifact into the process to spawn.
 */

import type { BuiltSuit, CompileInput } from "./build.js";
import type { CompileResult } from "./compile.js";
import type { PortableHookEvent } from "./manifest/hooks.js";
import type { ModelTier } from "./manifest/model.js";
import type { PermissionAxis } from "./manifest/permissions.js";
import type { SecretRef } from "./manifest/secrets.js";
import type { FileKind, Harness } from "./manifest/types.js";

export type EntryPoint = "interactive" | "resume" | "headless";
export type SwapClass = "live" | "next-turn" | "resume" | "restart" | "unsupported";
export type Visibility = "exclusive" | "additive" | "cannot-hide";
export type SurfaceKind = "skills" | "commands" | "agents" | "rules" | "mcp" | "hooks";
/** How compile hides an ambient item: per skill, per plugin, per MCP server, or every ambient MCP server at once. */
export type HideMechanism =
  | "skillOverrides"
  | "enabledPlugins"
  | "strictMcp"
  // Codex: per skill by full SKILL.md path, per MCP server, per plugin, and the bundled skills as a group.
  | "skillsConfig"
  | "mcpEnabled"
  | "pluginEnabled"
  | "bundledSkills";
const HIDE_MECHANISMS: readonly HideMechanism[] = [
  "skillOverrides",
  "enabledPlugins",
  "strictMcp",
  "skillsConfig",
  "mcpEnabled",
  "pluginEnabled",
  "bundledSkills",
];

/**
 * Something the harness loads that the suit didn't bring. `builtin` marks an
 * item that ships inside the harness binary, like its own tools (design §4,
 * spec correction 14).
 */
export interface AmbientItem {
  surface: SurfaceKind;
  name: string;
  source: string;
  executable: boolean;
  hideable: boolean;
  builtin: boolean;
  /**
   * The mechanism compile hides it with, optionally with what it names (the
   * plugin for `enabledPlugins`). A hideable item with none is hidden
   * whatever the probe found.
   */
  hideBy?: `${HideMechanism}` | `${HideMechanism}:${string}`;
}
/** `hash = digestOf(items)`. */
export interface AmbientInventory {
  items: AmbientItem[];
  hash: string;
}

export interface CapabilityTable {
  entryPoint: EntryPoint;
  surfaces: Record<SurfaceKind, { supported: boolean; visibility: Visibility; swap: SwapClass }>;
  rulesMode: "append" | "replace" | "unsupported";
  /**
   * Per axis, the values the adapter can enforce for the agent and its
   * subagents. `"*"` means every value of this axis is enforceable by the
   * harness (needed for `tool_deny`, whose values are tool names no list can
   * enumerate).
   */
  permissions: { [A in PermissionAxis]: readonly string[] };
  hookEvents: PortableHookEvent[];
  /** Which hiding mechanisms work on this version (the probe found their flags). */
  hide: Record<HideMechanism, boolean>;
  /** Whether the adapter emits the suit's `x-<harness>` native hooks. */
  nativeHooks: boolean;
  /** The flags the probe found. */
  flags: string[];
}

export interface ProbeResult {
  binary: string;
  version: string;
  tested: boolean;
  /**
   * The validator `validate` will use on this version: the harness's own
   * (`native`) or a schema probe. Known before compile, so an untested
   * version without a native validator is blocked without compiling.
   */
  validator: ValidationResult["kind"];
  capabilities: Record<EntryPoint, CapabilityTable>;
}

export interface Loss {
  code: "permission-unenforced" | "hook-unsupported" | "ambient-executable" | "rules-replace" | "other";
  message: string;
  waivable: boolean;
}

export interface Assessment {
  losses: Loss[];
  skipped: { key: string; reason: string }[];
  /** Ambient items the suit can't hide: the launch is additive. */
  additive: AmbientItem[];
  /** Non-hideable built-in items: part of the harness, listed in the banner (Task 21). */
  builtin: AmbientItem[];
  /** The owner's own config that stays active: listed, never a loss (D8). */
  ownConfig: AmbientItem[];
}

export interface ValidationResult {
  kind: "native" | "schema-probe";
  ok: boolean;
  messages: string[];
}

export type EnvValue = { literal: string } | { template: string; refs: SecretRef[] };

export interface Note {
  level: "info" | "warn";
  code: string;
  message: string;
}

/** `args` and `env` may contain `${STRONGSUIT_SESSION_HOME}` and `${STRONGSUIT_SESSION_ID}`, bound at launch. */
export interface AdapterOutput {
  args: string[];
  env: Record<string, EnvValue>;
  notes: Note[];
}

export interface LoadProfile {
  skillDescCap: number;
  skillListingBudget?: number;
  mcpSchemas: "upfront" | "lazy";
  eagerTools: string[];
  rules: "full" | "none";
  rulesBudget?: number;
  agents: "description" | "none";
  commands: "description" | "none";
}

/** One launch's session. */
export interface SessionContext {
  sessionId: string;
  sessionHome: string;
  cwd: string;
  /** The harness's own id for the session; empty while a harness that assigns it hasn't yet. */
  nativeId: string;
  resume: boolean;
}

/** The caller's arguments, parsed once (by `prepare`). */
export interface ParsedArgs {
  /** Arguments that would undo the suit, each with what to change. */
  refused: { arg: string; message: string }[];
  /** Passed to the harness, in order. */
  kept: string[];
  /** The caller asked for a non-interactive run. */
  headless: boolean;
}

/** The process to spawn. */
export interface Invocation {
  bin: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** A per-invocation secret file; `json` holds `${…}` templates the launcher renders (Task 13). */
  secretFile?: { path: string; json: unknown };
  /**
   * Values for the child's environment that hold `${…}` templates: the launcher
   * resolves them in memory at every launch and resume and adds them to `env`
   * for the spawn only. Nothing resolved is written anywhere. `urls` names the
   * remote servers the values go to (server → url); each must be https once
   * resolved, as for a secret file.
   */
  secretEnv?: { env: Record<string, string>; urls: Record<string, string> };
}

export interface Adapter {
  harness: Harness;
  adapterVersion: string;
  tiers: Partial<Record<ModelTier, string>>;
  ownsModel(model: string): boolean;
  probe(): Promise<ProbeResult>;
  /** Reads config; never starts servers. `suitSkills` names the suit's skills. */
  inventory(entry: EntryPoint, cwd: string, suitSkills: string[]): Promise<AmbientInventory>;
  /** `args` is the caller's kept arguments (`ParsedArgs.kept`); `version` is the probed harness version, when known. */
  assess(input: { suit: BuiltSuit; caps: CapabilityTable; ambient: AmbientInventory; args: string[]; cwd: string; version?: string }): Assessment;
  /**
   * Takes each owner's command, args, cwd and env from `input.launch` only,
   * never from the manifest. Executable entries of an `x-<harness>` block (native hooks and the
   * like) must not be emitted until milestone 2 gives them launch entries.
   */
  compile(input: CompileInput, io: { writeDir: string; finalDir: string }): AdapterOutput;
  validate(artifactDir: string, out: AdapterOutput, input: CompileInput): Promise<ValidationResult>;
  loadProfile(entry: EntryPoint): LoadProfile;
  /** Parses the caller's arguments; never throws for an unknown one. */
  parseArgs(args: string[]): ParsedArgs;
  /** The process to spawn: `bin` is `input.harnessBinary`; the caller's args come only from `parsed.kept`. */
  invocation(compiled: CompileResult, input: CompileInput, ctx: SessionContext, parsed: ParsedArgs): Invocation;
  /**
   * Only for a harness that names its own sessions: the id of the one this
   * session home holds, if it has one. Without it the launcher's id is the
   * native id.
   */
  nativeIdIn?(sessionHome: string): string | undefined;
  /** What to tell the owner on a resume whose suit differs from the one the session started with. */
  changedSuitNote?(suit: string): string;
  /** Lines to print once the harness has run and exited. */
  afterExit?(ctx: SessionContext): string[];
}

const FILE_KINDS: readonly FileKind[] = ["skills", "commands", "agents", "rules"];
const SURFACE_LABEL: Record<SurfaceKind, string> = {
  skills: "skills",
  commands: "commands",
  agents: "agents",
  rules: "rules",
  mcp: "MCP servers",
  hooks: "hooks",
};

/** An empty list or mapping (or null): a native `hooks` value with nothing to run. */
function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  return typeof v === "object" && Object.keys(v).length === 0;
}

/** The mechanism `hideBy` names, or undefined when it names none the table knows. */
function mechanismOf(hideBy: string): HideMechanism | undefined {
  const m = hideBy.split(":")[0];
  return (HIDE_MECHANISMS as readonly string[]).includes(m) ? (m as HideMechanism) : undefined;
}

/** Whether compile hides `it` on this table: it is hideable, and the mechanism it names (if any) works. */
export function hideableNow(it: AmbientItem, caps: CapabilityTable): boolean {
  if (!it.hideable) return false;
  if (it.hideBy === undefined) return true;
  const m = mechanismOf(it.hideBy);
  return m !== undefined && caps.hide[m] === true;
}

/**
 * The default assessment of `suit` on `harness`, from its capability table and
 * ambient inventory:
 * - a waivable loss per permission value the table can't enforce;
 * - a waivable loss per required hook whose event is unsupported, and a
 *   `skipped` entry per such optional hook;
 * - one loss that can't be waived when rules don't append (they replace the
 *   harness's own, or there are none), for every suit, even an empty one:
 *   suit rules and the notice must append (spec §3.1);
 * - a loss that can't be waived while the suit's `x-<harness>` block for the
 *   launching harness holds native hooks (v1 suits' `hooks` migrate there)
 *   and the adapter can't emit them (`caps.nativeHooks`): they were
 *   approved, so launching would silently drop them (an empty `hooks` holds
 *   none);
 * - unless `inherit: ambient`, each ambient item: one that `hideableNow`
 *   allows is hidden by compile and counts nowhere; any other is the
 *   owner's own config, listed in `ownConfig` and never a loss (D8). It is
 *   also `additive` when its surface isn't exclusive, or when the mechanism
 *   that hides it stopped working;
 * - `skipped` for each used item on an unsupported surface.
 *
 * A non-hideable built-in item is listed in `builtin` only: never a loss and
 * never additive. It exempts no permission axis (spec correction 14).
 */
export function assessFromCaps(suit: BuiltSuit, caps: CapabilityTable, ambient: AmbientInventory, harness: Harness): Assessment {
  const m = suit.resolved.manifest;
  const losses: Loss[] = [];
  const skipped: { key: string; reason: string }[] = [];
  const additive: AmbientItem[] = [];
  const builtin: AmbientItem[] = [];
  const ownConfig: AmbientItem[] = [];

  for (const axis of Object.keys(m.permissions) as PermissionAxis[]) {
    const value = m.permissions[axis];
    if (value === undefined) continue;
    const can = caps.permissions[axis] ?? [];
    if (can.includes("*")) continue;
    for (const v of Array.isArray(value) ? value : [value]) {
      if (!can.includes(v)) {
        losses.push({ code: "permission-unenforced", message: `${axis}=${v} can't be enforced on ${harness}`, waivable: true });
      }
    }
  }

  const hooksOn = caps.surfaces.hooks.supported;
  m.hooks.forEach((h, i) => {
    if (hooksOn && caps.hookEvents.includes(h.event)) return;
    const key = `hook:${suit.resolved.hookOrigins[i].id}`;
    if (h.optional) {
      skipped.push({ key, reason: `${h.event} hooks aren't supported on ${harness}` });
    } else {
      const why = hooksOn ? "the event isn't supported" : "hooks aren't supported";
      losses.push({ code: "hook-unsupported", message: `required hook ${key} (${h.event}) can't run on ${harness}: ${why}`, waivable: true });
    }
  });

  const native = m.x[harness];
  if (!caps.nativeHooks && native !== undefined && Object.hasOwn(native, "hooks") && !isEmpty(native.hooks)) {
    losses.push({
      code: "hook-unsupported",
      message: `x-${harness} hooks can't run yet: ${harness}'s adapter doesn't emit native hooks (milestone 2)`,
      waivable: false,
    });
  }

  if (caps.rulesMode !== "append") {
    const how = caps.rulesMode === "replace" ? "replaces its rules instead of appending to them" : "has no rules to append to";
    losses.push({
      code: "rules-replace",
      message: `${harness} ${how}; suit rules and the notice must append (spec §3.1)`,
      waivable: false,
    });
  }

  const inherit = m.inherit === "ambient";
  for (const it of ambient.items) {
    if (it.builtin) {
      if (!it.hideable) builtin.push(it);
      continue;
    }
    if (inherit || hideableNow(it, caps)) continue;
    ownConfig.push(it);
    // A hideable item that isn't hidden now: its mechanism stopped working.
    if (caps.surfaces[it.surface].visibility !== "exclusive" || it.hideable) additive.push(it);
  }

  for (const kind of FILE_KINDS) {
    if (caps.surfaces[kind].supported) continue;
    for (const name of m[kind]) skipped.push({ key: `${kind}:${name}`, reason: `${SURFACE_LABEL[kind]} aren't supported on ${harness}` });
  }
  if (!caps.surfaces.mcp.supported) {
    for (const name of Object.keys(m.mcp)) skipped.push({ key: `mcp:${name}`, reason: `${SURFACE_LABEL.mcp} aren't supported on ${harness}` });
  }

  return { losses, skipped, additive, builtin, ownConfig };
}
