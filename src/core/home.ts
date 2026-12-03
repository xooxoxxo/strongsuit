import os from "node:os";
import path from "node:path";

/**
 * The strongsuit home: `STRONGSUIT_HOME` if set, else `~/.strongsuit`.
 * Read at call time (unlike legacy `src/paths.ts`), so a process can move it.
 */
export function strongsuitHome(): string {
  return process.env.STRONGSUIT_HOME || path.join(os.homedir(), ".strongsuit");
}

export function suitsDir(): string {
  return path.join(strongsuitHome(), "suits");
}

export function libraryDir(): string {
  return path.join(strongsuitHome(), "library");
}

export function lockFilePath(): string {
  return path.join(strongsuitHome(), "suit.lock");
}

export function stagingDir(): string {
  return path.join(strongsuitHome(), "staging");
}

export function snapshotsDir(): string {
  return path.join(strongsuitHome(), "snapshots");
}

export function cacheDir(): string {
  return path.join(strongsuitHome(), "cache");
}

export function depsDir(): string {
  return path.join(strongsuitHome(), "deps");
}
