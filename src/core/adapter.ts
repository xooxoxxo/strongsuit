/**
 * The harness adapter contract (plan Task 20): what an adapter reports about
 * its harness (capabilities, ambient inventory), how a built suit is assessed
 * against that, and the compile and validate steps that turn a `CompileInput`
 * into launch arguments and files.
 *
 * Milestone 2's adapters implement this; `assessFromCaps` is their default
 * assessment.
 */

import type { BuiltSuit, CompileInput } from "./build.js";
import type { PortableHookEvent } from "./manifest/hooks.js";
import type { ModelTier } from "./manifest/model.js";
import { ALL_SCOPES, type PermissionAxis, type Scoped } from "./manifest/permissions.js";
import type { SecretRef } from "./manifest/secrets.js";
import type { FileKind, Harness } from "./manifest/types.js";

export type EntryPoint = "interactive" | "resume" | "headless";
export type SwapClass = "live" | "next-turn" | "resume" | "restart" | "unsupported";
export type Visibility = "exclusive" | "additive" | "cannot-hide";
export type SurfaceKind = "skills" | "commands" | "agents" | "rules" | "mcp" | "hooks";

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
   * Per scope, the values the adapter can enforce. `"*"` means every value of
   * this axis is enforceable by the harness (needed for `tool_deny`, whose
   * values are tool names no list can enumerate).
   */
  permissions: { [A in PermissionAxis]: Scoped<readonly string[]> };
  hookEvents: PortableHookEvent[];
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

export interface Adapter {
  harness: Harness;
  adapterVersion: string;
  tiers: Partial<Record<ModelTier, string>>;
  ownsModel(model: string): boolean;
  probe(): Promise<ProbeResult>;
  /** Reads config; never starts servers. */
  inventory(entry: EntryPoint, cwd: string): Promise<AmbientInventory>;
  assess(input: { suit: BuiltSuit; caps: CapabilityTable; ambient: AmbientInventory; passthrough: string[]; cwd: string }): Assessment;
  /**
   * Takes each owner's command, args, cwd and env from `input.launch` only,
   * never from the manifest. Executable entries of an `x-<harness>` block (native hooks and the
   * like) must not be emitted until milestone 2 gives them launch entries.
   */
  compile(input: CompileInput, io: { writeDir: string; finalDir: string }): AdapterOutput;
  validate(artifactDir: string, out: AdapterOutput, input: CompileInput): Promise<ValidationResult>;
  loadProfile(entry: EntryPoint): LoadProfile;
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

/**
 * The default assessment of `suit` on `harness`, from its capability table and
 * ambient inventory:
 * - a waivable loss per permission value (axis, scope) the table can't enforce;
 * - a waivable loss per required hook whose event is unsupported, and a
 *   `skipped` entry per such optional hook;
 * - a loss that can't be waived when rules replace the harness's own: suit
 *   rules and the notice must append (spec §3.1);
 * - a loss that can't be waived while the suit's `x-<harness>` block for the
 *   launching harness holds native hooks (v1 suits' `hooks` migrate there):
 *   they were approved, and adapters don't emit them until milestone 2, so
 *   launching would silently drop them (an empty `hooks` holds none);
 * - unless `inherit: ambient`, a waivable loss per ambient item that runs
 *   code and can't be hidden, and `additive` for every ambient item on a
 *   surface that isn't exclusive, whether or not the suit uses that surface;
 * - `skipped` for each used item on an unsupported surface.
 *
 * A non-hideable built-in item is listed in `builtin` only: never a loss and
 * never additive. It exempts no permission axis or scope (spec correction 14).
 */
export function assessFromCaps(suit: BuiltSuit, caps: CapabilityTable, ambient: AmbientInventory, harness: Harness): Assessment {
  const m = suit.resolved.manifest;
  const losses: Loss[] = [];
  const skipped: { key: string; reason: string }[] = [];
  const additive: AmbientItem[] = [];
  const builtin: AmbientItem[] = [];

  for (const axis of Object.keys(m.permissions) as PermissionAxis[]) {
    const scoped = m.permissions[axis];
    if (scoped === undefined) continue;
    for (const scope of ALL_SCOPES) {
      const value = scoped[scope];
      if (value === undefined) continue;
      const can = caps.permissions[axis]?.[scope] ?? [];
      if (can.includes("*")) continue;
      for (const v of Array.isArray(value) ? value : [value]) {
        if (!can.includes(v)) {
          losses.push({ code: "permission-unenforced", message: `${axis}=${v} can't be enforced for ${scope} on ${harness}`, waivable: true });
        }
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
  if (native !== undefined && Object.hasOwn(native, "hooks") && !isEmpty(native.hooks)) {
    losses.push({
      code: "hook-unsupported",
      message: `x-${harness} hooks can't run yet: ${harness}'s adapter doesn't emit native hooks (milestone 2)`,
      waivable: false,
    });
  }

  if (caps.rulesMode === "replace") {
    losses.push({
      code: "rules-replace",
      message: `${harness} replaces its rules instead of appending to them; suit rules and the notice must append (spec §3.1)`,
      waivable: false,
    });
  }

  const inherit = m.inherit === "ambient";
  for (const it of ambient.items) {
    if (it.builtin) {
      if (!it.hideable) builtin.push(it);
      continue;
    }
    if (inherit) continue;
    if (it.executable && !it.hideable) {
      losses.push({
        code: "ambient-executable",
        message: `${it.surface} '${it.name}' from ${it.source} runs code and can't be hidden on ${harness}`,
        waivable: true,
      });
    }
    if (caps.surfaces[it.surface].visibility !== "exclusive") additive.push(it);
  }

  for (const kind of FILE_KINDS) {
    const off = !caps.surfaces[kind].supported || (kind === "rules" && caps.rulesMode === "unsupported");
    if (!off) continue;
    for (const name of m[kind]) skipped.push({ key: `${kind}:${name}`, reason: `${SURFACE_LABEL[kind]} aren't supported on ${harness}` });
  }
  if (!caps.surfaces.mcp.supported) {
    for (const name of Object.keys(m.mcp)) skipped.push({ key: `mcp:${name}`, reason: `${SURFACE_LABEL.mcp} aren't supported on ${harness}` });
  }

  return { losses, skipped, additive, builtin };
}
