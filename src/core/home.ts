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

/** Claude Code's config dir: `CLAUDE_CONFIG_DIR` if set, else `~/.claude`. */
export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(userHome(), ".claude");
}

/** `p` as `~/…` when it is under the user's home; else unchanged. */
export function homeShown(p: string): string {
  if (p === "~" || p.startsWith("~/")) return p;
  const rel = path.relative(userHome(), p);
  if (rel === "") return "~";
  return !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join("/")}` : p;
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

/**
 * The cache root (D7): `STRONGSUIT_CACHE`; else `<STRONGSUIT_HOME>/cache`
 * when `STRONGSUIT_HOME` is set; else `$XDG_CACHE_HOME/strongsuit`; else
 * `~/.cache/strongsuit`. Made absolute, and read at call time.
 */
export function strongsuitCache(): string {
  if (process.env.STRONGSUIT_CACHE) return path.resolve(process.env.STRONGSUIT_CACHE);
  if (process.env.STRONGSUIT_HOME) return path.join(strongsuitHome(), "cache");
  return defaultStrongsuitCache();
}

/** `$XDG_CACHE_HOME/strongsuit`, else `~/.cache/strongsuit`, whatever `STRONGSUIT_CACHE`/`STRONGSUIT_HOME` say. */
export function defaultStrongsuitCache(): string {
  if (process.env.XDG_CACHE_HOME) return path.resolve(process.env.XDG_CACHE_HOME, "strongsuit");
  return path.join(os.homedir(), ".cache", "strongsuit");
}

/** Compiled artifacts: `<cache>/artifacts/<key>`, with `index.json` (`lastUsed`) beside them, outside every artifact. */
export function cacheDir(): string {
  return path.join(strongsuitCache(), "artifacts");
}

/** Prefetched dependency copies: `<cache>/deps/<id>`. */
export function depsDir(): string {
  return path.join(strongsuitCache(), "deps");
}
