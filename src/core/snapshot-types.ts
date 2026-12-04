import type { DepRecord } from "./deps/detect.js";
import type { FileKind, Harness, ManifestV2 } from "./manifest/types.js";

/** Points at a reviewed snapshot: `snapshots/<suit>/<id>`, whose content digest is `digest` (64 hex). */
export interface SnapshotRef {
  suit: string;
  id: string;
  digest: string;
}

/**
 * The reviewed body of a snapshot, stored as `snapshot.json` (canonical JSON).
 * `hookIds` is parallel to `manifest.hooks` and comes from the stage (C11),
 * never recomputed. Absent optionals are omitted, never `undefined` (C16).
 */
export interface SnapshotBody {
  manifest: ManifestV2;
  hookIds: string[];
  /**
   * Per harness, parallel to `nativeHookElements(manifest.x[h].hooks)`:
   * each native hook's `<layer>.<n>` id, from the stage (or carried with
   * its approved block), never recomputed.
   */
  xHookIds: Partial<Record<Harness, string[]>>;
  deps: DepRecord[];
  inactive: { key: string; reason: string; required?: boolean }[];
  sourceManifestHash: string;
}

/** A loaded, verified snapshot. `trees` is keyed `<kind>:<name>`; `root` is inside the snapshot dir. */
export interface Snapshot {
  ref: SnapshotRef;
  body: SnapshotBody;
  trees: Record<string, { kind: FileKind; name: string; root: string; hash: string }>;
}
