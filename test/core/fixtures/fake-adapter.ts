/**
 * A fake harness adapter (plan Task 20) and capability tables for tests.
 * Nothing here starts a process or touches the network.
 */

import fs from "node:fs";
import path from "node:path";
import {
  assessFromCaps,
  type Adapter,
  type AmbientInventory,
  type Assessment,
  type CapabilityTable,
  type EntryPoint,
  type EnvValue,
  type LoadProfile,
  type ParsedArgs,
  type SurfaceKind,
  type ValidationResult,
} from "../../../src/core/adapter.js";
import type { CompileInput } from "../../../src/core/build.js";
import { canonicalJson, digestOf } from "../../../src/core/hash.js";
import { PORTABLE_HOOK_EVENTS } from "../../../src/core/manifest/hooks.js";
import { parseSecretRefs } from "../../../src/core/manifest/secrets.js";
import type { Harness } from "../../../src/core/manifest/types.js";
import { walkTree } from "../../../src/core/tree.js";

export type DeepPartial<T> = T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

const SURFACES: readonly SurfaceKind[] = ["skills", "commands", "agents", "rules", "mcp", "hooks"];
const ENTRY_POINTS: readonly EntryPoint[] = ["interactive", "resume", "headless"];

/**
 * Full support: every surface exclusive and live, rules append, every
 * permission value, every portable hook event, every hiding mechanism. Native
 * hooks are off, so an `x-<harness>` hooks block stays a loss; no flags.
 */
function fullSupport(): CapabilityTable {
  const surfaces = {} as CapabilityTable["surfaces"];
  for (const s of SURFACES) surfaces[s] = { supported: true, visibility: "exclusive", swap: "live" };
  return {
    entryPoint: "interactive",
    surfaces,
    rulesMode: "append",
    permissions: {
      filesystem: ["read-only", "workspace-write", "full"],
      network: ["deny", "allow"],
      shell: ["deny", "prompt", "allow"],
      tool_deny: ["*"],
    },
    hookEvents: [...PORTABLE_HOOK_EVENTS],
    hide: { skillOverrides: true, enabledPlugins: true, strictMcp: true, skillsConfig: false, mcpEnabled: false, pluginEnabled: false, bundledSkills: false },
    nativeHooks: false,
    flags: [],
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Plain objects merge key by key; arrays and scalars replace; undefined is skipped. */
function deepMerge<T>(base: T, over: unknown): T {
  if (over === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(over)) return over as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = deepMerge(out[k], v);
  }
  return out as T;
}

/** A full-support capability table with `partial` deep-merged over it. */
export function fakeCaps(partial: DeepPartial<CapabilityTable> = {}): CapabilityTable {
  return deepMerge(fullSupport(), partial);
}

export interface FakeAdapterOptions {
  harness?: Harness;
  tested?: boolean;
  /** Per entry point, deep-merged over full support. */
  caps?: Partial<Record<EntryPoint, DeepPartial<CapabilityTable>>>;
  ambient?: AmbientInventory;
  assess?: Assessment;
  /** Puts a literal token into a file (`leak.txt`), an arg, or the env (`LEAK`). */
  leak?: { into: "file" | "arg" | "env"; token: string };
  validation?: ValidationResult;
  /** What `probe()` reports as the validator; defaults to `validation.kind`, else `native`. */
  validator?: ValidationResult["kind"];
  profile?: LoadProfile;
  /** What `parseArgs` returns; defaults to keeping every argument. */
  parsed?: ParsedArgs;
  /** The script `invocation` runs with `node -e`; defaults to `process.exit(0)`. */
  script?: string;
  /** Called with each compile input. */
  onCompile?: (input: CompileInput) => void;
}

export type FakeAdapter = Adapter & { calls: { compile: number; validate: number; assess: number } };

/** Copies a reviewed tree to `dest`: a directory's entries, or a single file as `dest/<basename>`. */
function copyTree(root: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const single = fs.lstatSync(root).isFile();
  for (const e of walkTree(root)) {
    const from = single ? root : path.join(root, ...e.path.split("/"));
    const to = path.join(dest, ...e.path.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (e.type === "dir") fs.mkdirSync(to, { recursive: true });
    else if (e.type === "symlink") fs.symlinkSync(e.target!, to);
    else {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, e.mode === "755" ? 0o755 : 0o644);
    }
  }
}

export function makeFakeAdapter(over: FakeAdapterOptions = {}): FakeAdapter {
  const calls = { compile: 0, validate: 0, assess: 0 };
  const harness = over.harness ?? "claude";
  return {
    harness,
    adapterVersion: "1.0.0",
    tiers: { fast: "fake-fast" },
    calls,
    ownsModel: (model) => /^fake-/.test(model),
    async probe() {
      const capabilities = {} as Record<EntryPoint, CapabilityTable>;
      for (const e of ENTRY_POINTS) capabilities[e] = deepMerge(fakeCaps({ entryPoint: e }), over.caps?.[e]);
      const validator = over.validator ?? over.validation?.kind ?? "native";
      return { binary: "fake", version: "9.9.9", tested: over.tested ?? true, validator, capabilities };
    },
    async inventory() {
      return over.ambient ?? { items: [], hash: digestOf([]) };
    },
    assess(input) {
      calls.assess++;
      return over.assess ?? assessFromCaps(input.suit, input.caps, input.ambient, harness);
    },
    compile(input: CompileInput, io) {
      calls.compile++;
      over.onCompile?.(input);
      fs.mkdirSync(io.writeDir, { recursive: true });
      fs.writeFileSync(path.join(io.writeDir, "suit.json"), canonicalJson(input.suit.resolved.manifest));
      for (const t of Object.values(input.suit.trees)) copyTree(t.root, path.join(io.writeDir, t.kind, t.name));
      fs.writeFileSync(path.join(io.writeDir, "model.txt"), input.model ?? "");

      const env: Record<string, EnvValue> = {};
      const mcp = input.suit.resolved.manifest.mcp;
      for (const name of Object.keys(mcp)) {
        const s = mcp[name];
        if (s.transport !== "stdio" || !Object.hasOwn(input.launch, `mcp:${name}`)) continue;
        // Launch entries only (adapter.ts): env values in a suit tree are taken from the artifact there.
        for (const [k, v] of Object.entries(input.launch[`mcp:${name}`].env ?? {})) {
          const refs = parseSecretRefs(v);
          env[k] = refs.length > 0 ? { template: v, refs } : { literal: v };
        }
      }
      const args = ["--suit-dir", io.finalDir];
      if (over.leak?.into === "file") fs.writeFileSync(path.join(io.writeDir, "leak.txt"), over.leak.token);
      if (over.leak?.into === "arg") args.push(over.leak.token);
      if (over.leak?.into === "env") env.LEAK = { literal: over.leak.token };
      return { args, env, notes: [] };
    },
    async validate() {
      calls.validate++;
      return over.validation ?? { kind: "native", ok: true, messages: [] };
    },
    loadProfile() {
      return (
        over.profile ?? {
          skillDescCap: 250,
          mcpSchemas: "upfront",
          eagerTools: [],
          rules: "full",
          agents: "description",
          commands: "description",
        }
      );
    },
    parseArgs(args) {
      return over.parsed ?? { refused: [], kept: args, headless: false };
    },
    invocation(_compiled, _input, ctx, parsed) {
      return { bin: process.execPath, args: ["-e", over.script ?? "process.exit(0)", ...parsed.kept], env: {}, cwd: ctx.cwd };
    },
  };
}
