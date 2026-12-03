import os from "node:os";
import path from "node:path";

/**
 * The strongsuit home: `STRONGSUIT_HOME` if set, else `~/.strongsuit`, made
 * absolute (a relative `STRONGSUIT_HOME` would give relative launch commands
 * and artifact dirs). Read at call time (unlike legacy `src/paths.ts`), so a
 * process can move it.
 */
export function strongsuitHome(): string {
  return path.resolve(process.env.STRONGSUIT_HOME || defaultStrongsuitHome());
}

/** The user's home directory (expands `~/` in manifest strings). */
export function userHome(): string {
  return os.homedir();
}

/** `~/.strongsuit`, whatever `STRONGSUIT_HOME` says. */
export function defaultStrongsuitHome(): string {
  return path.join(os.homedir(), ".strongsuit");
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
