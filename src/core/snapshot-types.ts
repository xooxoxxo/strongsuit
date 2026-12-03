/** Points at a reviewed snapshot: `snapshots/<suit>/<id>`, whose content digest is `digest` (64 hex). */
export interface SnapshotRef {
  suit: string;
  id: string;
  digest: string;
}
