/**
 * The prepare pipeline (plan Task 24): turns a reviewed suit spec into a
 * compiled artifact one launch can use, or says why it can't.
 *
 * Order: read the lock once; parse the spec; discover the layers through
 * their reviewed snapshots (unreviewed ones, ancestors included, return
 * `needs-review` before anything else runs); warn about live drift; resolve
 * and build from the snapshots; probe and inventory the harness; pick the
 * model; check every dependency the launch would run (prefetched copies, host
 * programs, scripts outside the suit tree); assess and classify support
 * (anything blocked returns before compile); compile; validate; check the
 * harness version; estimate the context cost.
 *
 * Principle 7: a dependency failure turns its owner off. For an MCP server or
 * an optional hook that is a warning (a block with `--strict`); for a
 * required hook it is a block. Blocked results never compile.
 *
 * Nothing persistent is written outside `cacheDir()`: `reviewState` removes
 * its temporary stage, and dependencies are only checked, never fetched.
 */

import type { Adapter, CapabilityTable, EntryPoint, Note } from "./adapter.js";
import { buildSuit, makeCompileInput, type BuiltSuit, type CompileInput } from "./build.js";
import { compile, type CompileResult } from "./compile.js";
import { estimateCost, type CostEstimate, type SchemaInventory } from "./cost.js";
import type { DepRecord } from "./deps/detect.js";
import { defaultResolver, verifyDepArtifact, type IntegrityResolver } from "./deps/resolve.js";
import { lockFilePath } from "./home.js";
import { parseLayerSpec, resolveLayers, type LayerLoader, type ResolvedSuit } from "./layers.js";
import { LockUnreadableError, readLockV2, type SuitLock } from "./lock.js";
import { resolveModel } from "./manifest/model.js";
import { ManifestError } from "./manifest/types.js";
import { escapeText } from "./review/plan.js";
import { reviewState } from "./review/state.js";
import { loadSnapshot, type Snapshot } from "./snapshot.js";
import { suitFile, loadSuitDoc } from "./suits.js";
import { classifySupport, type SupportReport } from "./support.js";

export interface PrepareInput {
  spec: string;
  adapter: Adapter;
  entryPoint: EntryPoint;
  cwd: string;
  launchArgs: string[];
  passthrough: string[];
  flags: { strict?: boolean; allowPermissionWidening?: boolean; degradedConsent?: string; allowUntested?: boolean };
  resolver?: IntegrityResolver;
  schemas?: SchemaInventory;
}

export type PrepareResult =
  | { ok: true; input: CompileInput; compiled: CompileResult; support: SupportReport; cost: CostEstimate; warnings: string[]; notes: Note[] }
  | { ok: false; reason: "needs-review" | "blocked" | "invalid"; details: string[]; lossDigest?: string };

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
 * listed as `"<name>: <error>"`.
 */
function discoverLayers(
  names: string[],
  entryOf: (name: string) => SuitLock | undefined,
): { snapshots: Record<string, Snapshot>; reviewed: string[]; missing: string[] } {
  const snapshots: Record<string, Snapshot> = Object.create(null);
  const reviewed: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const ref = entryOf(name)?.snapshot;
    if (ref === undefined) {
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
  return { snapshots, reviewed, missing };
}

/**
 * A model problem names the suit file of the layer the model came from (the
 * last layer that sets one), not the `"model"` placeholder `resolveModel`
 * puts in the file slot.
 */
function modelProblem(text: string, resolved: ResolvedSuit, snapshots: Record<string, Snapshot>): string {
  const prefix = "model: ";
  if (!text.startsWith(prefix)) return text;
  const layer = [...resolved.layers].reverse().find((l) => snapshots[l].body.manifest.model !== undefined);
  return layer === undefined ? text : `${suitFile(layer)}: ${text.slice(prefix.length)}`;
}

/**
 * Why `records` (one owner's) can't launch as reviewed, or undefined:
 * - a prefetched package copy must still match its recorded tree hash (Q1);
 * - an installed program is looked up again: it must still be found at the
 *   path it was approved by, and that path must still resolve to the
 *   approved realpath (Q2);
 * - a script outside the suit tree must still have its reviewed content (Q2).
 * Scripts inside a suit tree run from the snapshot, which `loadSnapshot`
 * verified. A lookup that throws counts as a change (fail closed).
 */
async function depProblem(records: DepRecord[], resolver: IntegrityResolver): Promise<string | undefined> {
  for (const d of records) {
    if (d.artifact !== undefined && !verifyDepArtifact(d).ok) return DEP_COPY_REASON;
  }
  for (const d of records) {
    if (d.status !== "pinned" || d.addedFor !== undefined) continue;
    const host = d.kind === "host" && d.launchPath !== undefined;
    const script = d.kind === "script" && d.inTree === undefined && d.contentSha256 !== undefined;
    if (!host && !script) continue;
    let again: DepRecord[];
    try {
      again = await resolver.resolve([d], { mode: "check", previous: [d], suitRoots: {} });
    } catch {
      again = [];
    }
    const now = again.length === 1 ? again[0] : undefined;
    const same =
      now !== undefined &&
      now.status === "pinned" &&
      now.kind === d.kind &&
      now.resolvedPath === d.resolvedPath &&
      (host ? now.launchPath === d.launchPath : now.contentSha256 === d.contentSha256);
    if (!same) return `${host ? "program" : "script"} '${d.spec}' changed since review; run suit review`;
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
    (required || strict ? blocked : warnings).push(`${key}: ${reason}`);
  }
  return { off, blocked, warnings };
}

export async function prepare(p: PrepareInput): Promise<PrepareResult> {
  const strict = p.flags.strict === true;
  const resolver = p.resolver ?? defaultResolver();
  const warnings: string[] = [];
  const notes: Note[] = [];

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
  const { snapshots, reviewed, missing } = discoverLayers(names, entryOf);
  if (missing.length > 0) return { ok: false, reason: "needs-review", details: missing };

  // 4. Live drift: warned about; the build uses the reviewed snapshots.
  for (const layer of reviewed) {
    const st = await reviewState(layer, read, resolver);
    if (st.state !== "drifted" && st.state !== "unavailable") continue;
    const keys = [...[...st.changed, ...st.added, ...st.removed].map(escapeText), ...st.unreadable];
    warnings.push(`${layer}: changed since review (${keys.join(", ")}); using the reviewed snapshot`);
  }

  // 6. Resolve the layers from their snapshots.
  const load: LayerLoader = (name) => {
    if (!Object.prototype.hasOwnProperty.call(snapshots, name)) throw new Error(`layer '${name}': no reviewed snapshot`);
    return { manifest: snapshots[name].body.manifest, hookIds: snapshots[name].body.hookIds };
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
    return invalid([message(err)]);
  }

  // 8. The harness.
  const { adapter } = p;
  const probe = await adapter.probe();
  const caps: CapabilityTable = probe.capabilities[p.entryPoint];
  const ambient = await adapter.inventory(p.entryPoint, p.cwd);

  // 9. The model.
  let model: string | undefined;
  try {
    const picked = resolveModel(resolved.manifest.model, adapter.harness, adapter, { strict });
    model = picked.model;
    warnings.push(...picked.warnings.map((w) => modelProblem(w, resolved, snapshots)));
  } catch (err) {
    if (err instanceof ManifestError) return invalid([modelProblem(message(err), resolved, snapshots)]);
    throw err;
  }

  // 10. Dependencies (decision Q1, Q2).
  const deps = await checkDeps(suit, resolver, strict);
  warnings.push(...deps.warnings);

  // 11. Assess and classify. Anything blocked returns before compile.
  const assessment = adapter.assess({ suit, caps, ambient, passthrough: p.passthrough, cwd: p.cwd });
  const support = classifySupport(assessment, suit, adapter.harness, { strict, degradedConsent: p.flags.degradedConsent });
  const blocked = [...deps.blocked, ...support.blocked.map((f) => f.message)];
  if (blocked.length > 0) {
    return support.lossDigest === null
      ? { ok: false, reason: "blocked", details: blocked }
      : { ok: false, reason: "blocked", details: blocked, lossDigest: support.lossDigest };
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
      harnessVersion: probe.version,
      adapterVersion: adapter.adapterVersion,
      entryPoint: p.entryPoint,
      skipped,
      ambient,
      launchArgs: [...p.launchArgs],
    };
    input = makeCompileInput(model === undefined ? fields : { ...fields, model });
  } catch (err) {
    return invalid([message(err)]);
  }

  // 13. Compile.
  const compiled = compile(input, adapter);
  notes.push(...compiled.notes);

  // 14. Validate.
  const validation = await adapter.validate(compiled.artifactDir, { args: compiled.args, env: compiled.env, notes: compiled.notes }, input);
  if (!validation.ok) return invalid(validation.messages.length > 0 ? validation.messages : [`${adapter.harness} validation failed`]);

  // 15. A harness version strongsuit hasn't been tested on.
  if (!probe.tested) {
    if (validation.kind === "schema-probe" && p.flags.allowUntested !== true) {
      return { ok: false, reason: "blocked", details: [`v${probe.version} is untested and has no native validator; pass --allow-untested`] };
    }
    notes.push({ level: "warn", code: "untested-version", message: `not yet tested on v${probe.version}` });
  }

  // 16. Cost.
  const cost = estimateCost(input, adapter.loadProfile(p.entryPoint), p.schemas);

  return { ok: true, input, compiled, support, cost, warnings: [...new Set(warnings)], notes };
}
