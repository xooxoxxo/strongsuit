/**
 * The prepare pipeline (plan Task 24): turns a reviewed suit spec into a
 * compiled artifact one launch can use, or says why it can't.
 *
 * Order: parse the caller's arguments once (a refused one blocks before
 * anything else, and the parse picks the entry point); read the lock once;
 * parse the spec; discover the layers through
 * their reviewed snapshots (unreviewed ones, ancestors included, return
 * `needs-review` before anything else runs); warn about live drift; resolve
 * and build from the snapshots; probe and inventory the harness; pick the
 * model (the probe's table for the entry point and its binary go into the
 * compile input, so compile and validate see what assessment saw); check
 * every dependency the launch would run (prefetched copies, host
 * programs by their launch path); assess and
 * classify the suit as it will launch; block an untested version without a
 * native validator (anything blocked returns before compile); compile;
 * validate, with the validator the probe reported; estimate the context cost.
 *
 * Principle 7: a dependency failure turns its owner off. For an MCP server or
 * an optional hook that is a warning (a block with `--strict`); for a
 * required hook it is a block. Blocked results never compile.
 *
 * Nothing persistent is written outside `cacheDir()`: `reviewState` removes
 * its temporary stage, and dependencies are only checked, never fetched.
 */

import type { Adapter, CapabilityTable, EntryPoint, Note, ParsedArgs, ProbeResult } from "./adapter.js";
import { buildSuit, makeCompileInput, nativeCommands, NativeHookBlockedError, type BuiltSuit, type CompileInput } from "./build.js";
import { compile, SecretInOutputError, type CompileResult } from "./compile.js";
import { estimateCost, type CostEstimate, type SchemaInventory } from "./cost.js";
import type { DepRecord } from "./deps/detect.js";
import { defaultResolver, verifyDepArtifact, type IntegrityResolver } from "./deps/resolve.js";
import { lockFilePath } from "./home.js";
import { parseLayerSpec, resolveLayers, type LayerLoader, type ResolvedSuit } from "./layers.js";
import { LockUnreadableError, readLockV2, type SuitLock } from "./lock.js";
import { resolveModel } from "./manifest/model.js";
import { ManifestError } from "./manifest/types.js";
import { escapeText } from "./review/plan.js";
import { inactiveLines } from "./review/review-suit.js";
import { reviewState } from "./review/state.js";
import { loadSnapshot, type Snapshot } from "./snapshot.js";
import { suitFile, loadSuitDoc } from "./suits.js";
import { classifySupport, type SupportReport } from "./support.js";

export interface PrepareInput {
  spec: string;
  adapter: Adapter;
  cwd: string;
  /** The caller's arguments, parsed once by `adapter.parseArgs`. */
  args: string[];
  /** Resuming a session; a headless parse wins over it. */
  resume: boolean;
  flags: { strict?: boolean; allowPermissionWidening?: boolean; degradedConsent?: string; allowUntested?: boolean };
  resolver?: IntegrityResolver;
  schemas?: SchemaInventory;
}

export type PrepareResult =
  | {
      ok: true;
      input: CompileInput;
      compiled: CompileResult;
      support: SupportReport;
      cost: CostEstimate;
      warnings: string[];
      notes: Note[];
      parsed: ParsedArgs;
      probe: ProbeResult;
    }
  /** `suits`: the layers to review, names only; `details` keeps the messages. */
  | { ok: false; reason: "needs-review"; details: string[]; suits: string[] }
  | { ok: false; reason: "blocked" | "invalid"; details: string[]; lossDigest?: string };

/** Why an owner whose prefetched copy fails its check is turned off. */
export const DEP_COPY_REASON = "dependency copy missing or changed; run suit review";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const invalid = (details: string[]): PrepareResult => ({ ok: false, reason: "invalid", details });

/**
 * The layers `names` reach through `extends`, in discovery order (each name,
 * then its parents). A reviewed layer is walked through its verified
 * snapshot's manifest (`SnapshotTamperError` throws); an unreviewed one is
 * listed in `missing` and walked through its live manifest only to find its
 * parents, so unreviewed ancestors are listed too. A live read failure is
 * listed as `"<name>: <error>"`; `unreviewed` has the names alone.
 */
function discoverLayers(
  names: string[],
  entryOf: (name: string) => SuitLock | undefined,
): { snapshots: Record<string, Snapshot>; reviewed: string[]; missing: string[]; unreviewed: string[] } {
  const snapshots: Record<string, Snapshot> = Object.create(null);
  const reviewed: string[] = [];
  const missing: string[] = [];
  const unreviewed: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const ref = entryOf(name)?.snapshot;
    if (ref === undefined) {
      unreviewed.push(name);
      let parents: string[] = [];
      try {
        parents = loadSuitDoc(name).manifest.extends;
        missing.push(name);
      } catch (err) {
        missing.push(`${name}: ${message(err)}`);
      }
      for (const parent of parents) visit(parent);
      return;
    }
    const snap = loadSnapshot(ref);
    snapshots[name] = snap;
    reviewed.push(name);
    for (const parent of snap.body.manifest.extends) visit(parent);
  };
  for (const name of names) visit(name);
  return { snapshots, reviewed, missing, unreviewed };
}

/**
 * `resolveModel`'s error with the suit file of the layer the model came from
 * (the last layer that sets one) in place of the `"model"` placeholder it
 * puts in the file slot (carried from Task 7).
 */
function modelError(err: ManifestError, resolved: ResolvedSuit, snapshots: Record<string, Snapshot>): ManifestError {
  const layer = [...resolved.layers].reverse().find((l) => snapshots[l].body.manifest.model !== undefined);
  if (layer === undefined) return err;
  const problem = err.message.slice(`${err.file}: `.length);
  return new ManifestError(suitFile(layer), err.field, problem);
}

/**
 * Why `records` (one owner's) can't launch as reviewed, or undefined:
 * - a prefetched package copy must still match its recorded tree hash (Q1);
 * - an installed program is looked up again by the path launch runs
 *   (`launchPath`, else `resolvedPath`), never through PATH: that path must
 *   still resolve to the approved realpath (Q2). A different PATH at launch
 *   changes nothing, because launch runs the absolute path.
 * Programs and paths inside a suit tree run from the snapshot, which
 * `loadSnapshot` verified; files outside it aren't pinned (D5). A lookup
 * that throws counts as a change (fail closed).
 */
async function depProblem(records: DepRecord[], resolver: IntegrityResolver): Promise<string | undefined> {
  for (const d of records) {
    if (d.artifact !== undefined && !verifyDepArtifact(d).ok) return DEP_COPY_REASON;
  }
  for (const d of records) {
    const runs = d.launchPath ?? d.resolvedPath;
    if (d.status !== "pinned" || d.addedFor !== undefined || d.kind !== "host" || runs === undefined) continue;
    // Looked up by its explicit path, so PATH plays no part.
    let again: DepRecord[];
    try {
      again = await resolver.resolve([{ ...d, spec: runs }], { mode: "check", previous: [d] });
    } catch {
      again = [];
    }
    const now = again.length === 1 ? again[0] : undefined;
    const same = now !== undefined && now.status === "pinned" && now.kind === "host" && now.resolvedPath === d.resolvedPath;
    if (!same) return `program '${d.spec}' changed since review; run suit review`;
  }
  return undefined;
}

/**
 * Checks every active owner's dependencies. Each failing owner is turned off
 * (`off`); its message is a block for a required hook, or with `strict`, and
 * a warning otherwise. Owner keys are matched without case and reported with
 * the merged suit's spelling.
 */
async function checkDeps(
  suit: BuiltSuit,
  resolver: IntegrityResolver,
  strict: boolean,
): Promise<{ off: { key: string; reason: string }[]; blocked: string[]; warnings: string[] }> {
  const m = suit.resolved.manifest;
  const owners = new Map<string, { key: string; required: boolean }>();
  for (const name of Object.keys(m.mcp)) owners.set(`mcp:${name}`.toLowerCase(), { key: `mcp:${name}`, required: false });
  suit.resolved.hookOrigins.forEach((h, i) => owners.set(`hook:${h.id}`.toLowerCase(), { key: `hook:${h.id}`, required: !m.hooks[i].optional }));
  // Native hooks are restrictions (C10): a failing one blocks.
  for (const c of nativeCommands(suit.resolved)) owners.set(c.owner.toLowerCase(), { key: c.owner, required: true });
  const inactive = new Set(suit.inactive.map((i) => i.key.toLowerCase()));

  const byOwner = new Map<string, DepRecord[]>();
  for (const d of suit.deps) {
    const o = d.owner.toLowerCase();
    if (!owners.has(o) || inactive.has(o)) continue;
    byOwner.set(o, [...(byOwner.get(o) ?? []), d]);
  }

  const off: { key: string; reason: string }[] = [];
  const blocked: string[] = [];
  const warnings: string[] = [];
  for (const [o, records] of byOwner) {
    const reason = await depProblem(records, resolver);
    if (reason === undefined) continue;
    const { key, required } = owners.get(o)!;
    off.push({ key, reason });
    (required || strict ? blocked : warnings).push(...inactiveLines([{ key, reason }]));
  }
  return { off, blocked, warnings };
}

/**
 * The suit as it will launch: the owners in `off` removed from the merged
 * manifest (with their hook origins and dependency records), so the
 * assessment and its loss digest cover only what runs.
 */
function withoutOwners(suit: BuiltSuit, off: { key: string }[]): BuiltSuit {
  if (off.length === 0) return suit;
  const gone = new Set(off.map((o) => o.key.toLowerCase()));
  const m = suit.resolved.manifest;
  const mcp: typeof m.mcp = Object.create(null);
  for (const name of Object.keys(m.mcp)) if (!gone.has(`mcp:${name}`.toLowerCase())) mcp[name] = m.mcp[name];
  const keep = suit.resolved.hookOrigins.map((h) => !gone.has(`hook:${h.id}`.toLowerCase()));
  const manifest = { ...m, mcp, hooks: m.hooks.filter((_, i) => keep[i]) };
  const hookOrigins = suit.resolved.hookOrigins.filter((_, i) => keep[i]);
  const deps = suit.deps.filter((d) => !gone.has(d.owner.toLowerCase()));
  return { ...suit, resolved: { ...suit.resolved, manifest, hookOrigins }, deps };
}

export async function prepare(p: PrepareInput): Promise<PrepareResult> {
  const strict = p.flags.strict === true;
  const resolver = p.resolver ?? defaultResolver();
  const warnings: string[] = [];
  const notes: Note[] = [];
  const { adapter } = p;

  // 0. The caller's arguments, parsed once. A refused one blocks before anything else.
  const parsed = adapter.parseArgs(p.args);
  if (parsed.refused.length > 0) return { ok: false, reason: "blocked", details: parsed.refused.map((r) => r.message) };
  const entryPoint: EntryPoint = parsed.headless ? "headless" : p.resume ? "resume" : "interactive";

  // 1. The lock, read once.
  const read = readLockV2();
  if (read.state === "unreadable") throw new LockUnreadableError(lockFilePath(), read.error);
  const entryOf = (name: string): SuitLock | undefined =>
    read.state === "ok" && Object.prototype.hasOwnProperty.call(read.lock.suits, name) ? read.lock.suits[name] : undefined;

  // 2. The spec.
  let names: string[];
  try {
    names = parseLayerSpec(p.spec);
  } catch (err) {
    return invalid([message(err)]);
  }

  // 3 and 5. The layers, through their verified snapshots.
  const { snapshots, reviewed, missing, unreviewed } = discoverLayers(names, entryOf);
  if (missing.length > 0) return { ok: false, reason: "needs-review", details: missing, suits: unreviewed };

  // 4. Live drift: warned about; the build uses the reviewed snapshots.
  // A warning even with --strict: build and launch use the verified
  // snapshot, so drift can never make the launch fail open.
  for (const layer of reviewed) {
    const st = await reviewState(layer, read, resolver);
    if (st.state !== "drifted" && st.state !== "unavailable") continue;
    const keys = [...[...st.changed, ...st.added, ...st.removed].map(escapeText), ...st.unreadable];
    warnings.push(`${layer}: changed since review (${keys.join(", ")}); using the reviewed snapshot`);
  }

  // 6. Resolve the layers from their snapshots.
  const load: LayerLoader = (name) => {
    if (!Object.prototype.hasOwnProperty.call(snapshots, name)) throw new Error(`layer '${name}': no reviewed snapshot`);
    const body = snapshots[name].body;
    return { manifest: body.manifest, hookIds: body.hookIds, xHookIds: body.xHookIds };
  };
  let resolved: ResolvedSuit;
  try {
    resolved = resolveLayers(names, load, { strict, allowPermissionWidening: p.flags.allowPermissionWidening === true });
  } catch (err) {
    return invalid([message(err)]);
  }
  warnings.push(...resolved.warnings);

  // 7. Build.
  let suit: BuiltSuit;
  try {
    suit = buildSuit(resolved, snapshots, { strict });
  } catch (err) {
    // A native hook restriction that can't be honoured blocks (C10); consent can't waive it.
    if (err instanceof NativeHookBlockedError) return { ok: false, reason: "blocked", details: err.lines };
    return invalid([message(err)]);
  }

  // 8. The harness.
  const probe = await adapter.probe();
  const caps: CapabilityTable = probe.capabilities[entryPoint];
  const suitSkills = Object.values(suit.trees)
    .filter((t) => t.kind === "skills")
    .map((t) => t.name);
  const ambient = await adapter.inventory(entryPoint, p.cwd, suitSkills);

  // 9. The model.
  // Asked strictly so the problem arrives as a ManifestError; without
  // --strict it is a warning and no model, as resolveModel itself does.
  let model: string | undefined;
  try {
    model = resolveModel(resolved.manifest.model, adapter.harness, adapter, { strict: true }).model;
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    const named = modelError(err, resolved, snapshots).message;
    if (strict) return invalid([named]);
    warnings.push(named);
  }

  // 10. Dependencies (decision Q1, Q2).
  const deps = await checkDeps(suit, resolver, strict);
  warnings.push(...deps.warnings);

  // 11. Assess and classify what launches. Anything blocked returns before
  // compile. A dependency block can't be waived, so then no digest is offered.
  const launching = withoutOwners(suit, deps.off);
  const assessment = adapter.assess({ suit: launching, caps, ambient, args: parsed.kept, cwd: p.cwd, version: probe.version });
  const support = classifySupport(assessment, launching, adapter.harness, { strict, degradedConsent: p.flags.degradedConsent });
  const blocked = [...deps.blocked, ...support.blocked.map((f) => f.message)];
  if (blocked.length > 0) {
    return support.lossDigest === null || deps.blocked.length > 0
      ? { ok: false, reason: "blocked", details: blocked }
      : { ok: false, reason: "blocked", details: blocked, lossDigest: support.lossDigest };
  }

  // 15a. An untested version with no native validator: blocked before compile.
  if (!probe.tested && probe.validator === "schema-probe" && p.flags.allowUntested !== true) {
    return { ok: false, reason: "blocked", details: [`v${probe.version} is untested and has no native validator; pass --allow-untested`] };
  }
  warnings.push(...support.warnings.map((f) => f.message));

  // 12. The compile input: what the assessment skipped, then the owners step 10 turned off.
  const skipped = [...assessment.skipped];
  for (const o of deps.off) if (!skipped.some((s) => s.key === o.key)) skipped.push(o);
  let input: CompileInput;
  try {
    const fields = {
      suit,
      harness: adapter.harness,
      harnessBinary: probe.binary,
      harnessVersion: probe.version,
      adapterVersion: adapter.adapterVersion,
      entryPoint,
      skipped,
      ambient,
      caps,
      validator: probe.validator,
    };
    input = makeCompileInput(model === undefined ? fields : { ...fields, model });
  } catch (err) {
    return invalid([message(err)]);
  }

  // 13. Compile. Output carrying a token or a session path is a result, not a throw.
  let compiled: CompileResult;
  try {
    compiled = compile(input, adapter);
  } catch (err) {
    if (err instanceof SecretInOutputError) return invalid([err.message]);
    throw err;
  }
  notes.push(...compiled.notes);

  // 14. Validate.
  const validation = await adapter.validate(compiled.artifactDir, { args: compiled.args, env: compiled.env, notes: compiled.notes }, input);
  if (!validation.ok) return invalid(validation.messages.length > 0 ? validation.messages : [`${adapter.harness} validation failed`]);

  // 15b. The validator must be the one the probe reported (step 15a relied on it).
  if (validation.kind !== probe.validator) {
    return {
      ok: false,
      reason: "blocked",
      details: [`${adapter.harness} validated with a ${validation.kind} validator, but its probe reported ${probe.validator}`],
    };
  }
  if (!probe.tested) notes.push({ level: "warn", code: "untested-version", message: `not yet tested on v${probe.version}` });

  // 16. Cost.
  const cost = estimateCost(input, adapter.loadProfile(entryPoint), p.schemas);

  return { ok: true, input, compiled, support, cost, warnings: [...new Set(warnings)], notes, parsed, probe };
}
