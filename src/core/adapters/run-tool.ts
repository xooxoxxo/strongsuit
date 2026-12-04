/**
 * Runs a harness's own tool (`claude --version` and the like) and finds its
 * binary on `PATH`. Both go through a seam tests can replace, so a probe can
 * be tested without the harness installed.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface ToolResult {
  /** The exit code; null when the process didn't start or was killed. */
  status: number | null;
  stdout: string;
  stderr: string;
}

export type ToolRunner = (bin: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => ToolResult;
export type BinaryResolver = (name: string) => string | undefined;

const DEFAULT_TIMEOUT_MS = 10_000;

const realRunner: ToolRunner = (bin, args, opts = {}) => {
  const r = spawnSync(bin, args, {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: opts.env ?? process.env,
  });
  const stderr = r.stderr ?? "";
  return { status: r.status, stdout: r.stdout ?? "", stderr: stderr === "" && r.error ? r.error.message : stderr };
};

/** The first executable regular file named `name` in a `PATH` directory, as an absolute path. */
const realResolver: BinaryResolver = (name) => {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const p = path.resolve(dir, name);
    try {
      if (!fs.statSync(p).isFile()) continue;
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      continue;
    }
  }
  return undefined;
};

let runner: ToolRunner | null = null;
let resolver: BinaryResolver | null = null;

/** Test seam: replaces the runner; null restores the real one. */
export function setToolRunner(r: ToolRunner | null): void {
  runner = r;
}

/** Test seam: replaces the `PATH` lookup; null restores the real one. */
export function setBinaryResolver(r: BinaryResolver | null): void {
  resolver = r;
}

/** Runs `bin` with `args` (spawnSync, no shell, 10 s unless `timeoutMs`). Never throws for a failed run. */
export function runTool(bin: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }): ToolResult {
  return (runner ?? realRunner)(bin, args, opts);
}

/** `name` found on `PATH`, as an absolute path, or undefined. */
export function resolveBinary(name: string): string | undefined {
  return (resolver ?? realResolver)(name);
}
