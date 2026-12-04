/**
 * The public API of strongsuit's cross-harness core (milestone 1). The CLI
 * (milestone 3) and the harness adapters (milestone 2) import from here.
 * Internal helpers (staging, publishing, tree walks, prefetch) stay in their
 * modules.
 */

// Home and hashing.
export { cacheDir, depsDir, libraryDir, lockFilePath, snapshotsDir, strongsuitCache, strongsuitHome, suitsDir } from "./home.js";
export { canonicalJson, digestOf, sha256Hex } from "./hash.js";

// Manifest v2.
export { HARNESSES, ManifestError, type FileKind, type Harness, type HookV2, type ManifestV2, type McpServerV2, type ModelSpec, type Permissions } from "./manifest/types.js";
export { parseManifestV2 } from "./manifest/parse.js";
export { serializeManifestV2 } from "./manifest/serialize.js";
export { resolveModel, type ModelTier } from "./manifest/model.js";
export { PORTABLE_HOOK_EVENTS, type PortableHookEvent } from "./manifest/hooks.js";
export { narrowsOrEqual, type PermissionAxis } from "./manifest/permissions.js";
export { MissingSecretError, SecretRefError, parseSecretRefs, type SecretReader, type SecretRef } from "./manifest/secrets.js";

// Suits and layers.
export { listSuitNames, loadSuitDoc, saveSuitV2, suitFile, type SuitDoc } from "./suits.js";
export { LayerCycleError, XMergeConflictError, parseLayerSpec, resolveLayers, type LayerLoader, type LoadedLayer, type ResolveOptions, type ResolvedSuit } from "./layers.js";

// Dependencies (C6: the resolver's options are `DepResolveOptions`).
export type { DepKind, DepRecord } from "./deps/detect.js";
export { defaultResolver, verifyDepArtifact, type DepResolveOptions, type IntegrityResolver } from "./deps/resolve.js";

// Review, lock and snapshots.
export { RejectedRestrictionError, reviewSuit, type ReviewOutcome, type ReviewSuitOptions } from "./review/review-suit.js";
export { reviewState, type ReviewState } from "./review/state.js";
export { escapeText, type ReviewItemV2 } from "./review/plan.js";
export {
  LockConflictError,
  LockUnreadableError,
  originOf,
  readLockV2,
  recordLocalOrigin,
  revisionOf,
  type LockFileV2,
  type LockRead,
  type Origin,
  type PinnedItem,
  type SuitLock,
} from "./lock.js";
export { SnapshotTamperError, loadSnapshot, type Snapshot, type SnapshotBody, type SnapshotRef } from "./snapshot.js";

// Adapters, build, support, compile, cost, prepare.
export {
  assessFromCaps,
  hideableNow,
  type Adapter,
  type AdapterOutput,
  type AmbientInventory,
  type AmbientItem,
  type Assessment,
  type CapabilityTable,
  type EntryPoint,
  type EnvValue,
  type HideMechanism,
  type Invocation,
  type LoadProfile,
  type Loss,
  type Note,
  type ParsedArgs,
  type ProbeResult,
  type SessionContext,
  type SurfaceKind,
  type SwapClass,
  type ValidationResult,
  type Visibility,
} from "./adapter.js";
export { ARTIFACT_VAR, bindArtifact, buildSuit, makeCompileInput, type BuiltSuit, type CompileInput, type LaunchEntry } from "./build.js";
export { noticeText } from "./notice.js";
export { classifySupport, lossDigest, type Finding, type SupportReport } from "./support.js";
export { SecretInOutputError, cacheKey, compile, type CompileResult } from "./compile.js";
export { pruneCache, type PruneOptions, type PruneReport } from "./prune.js";
export { estimateCost, formatTokens, type CostEstimate, type SchemaInventory } from "./cost.js";
export { DEP_COPY_REASON, prepare, type PrepareInput, type PrepareResult } from "./prepare.js";
