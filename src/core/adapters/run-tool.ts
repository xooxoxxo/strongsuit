/**
 * Runs a harness's own tool (`claude --version` and the like) and finds its
 * binary on `PATH`. Both go through a seam tests can replace, so a probe can
 * be tested without the harness installed.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { programExts } from "../deps/resolve.js";

export interface ToolResult {
  /** The exit code; null when the process didn't start or was killed. */
  status: number | null;
  stdout: string;
  stderr: string;
}

export type ToolRunner = (bin: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => ToolResult;
export type BinaryResolver = (name: string) => string | undefined;

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * The real runner: spawnSync without a shell. At the timeout the tool gets
 * SIGKILL, not the default SIGTERM: spawnSync waits for the child to exit,
 * so a tool that ignores SIGTERM would hang the caller. A timed-out run has
 * status null and stderr `timed out after <n> s`.
 */
export const spawnTool: ToolRunner = (bin, args, opts = {}) => {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const r = spawnSync(bin, args, {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    env: opts.env ?? process.env,
  });
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return { status: null, stdout, stderr: `timed out after ${timeoutMs / 1000} s` };
  return { status: r.status, stdout, stderr: stderr === "" && r.error ? r.error.message : stderr };
};

/**
 * The first executable regular file named `name` in a `pathEnv` directory, as
 * an absolute path. On Windows a name without a suffix is tried with each
 * PATHEXT suffix only, as cmd looks it up (`claude` finds `claude.exe`, never
 * npm's extensionless sh shim beside it, which Windows can't run).
 */
export function findOnPath(name: string, opts: { pathEnv?: string; platform?: NodeJS.Platform; pathExt?: string } = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const exts = path.extname(name) === "" ? programExts(platform, opts.pathExt ?? process.env.PATHEXT) : [];
  const names = exts.length > 0 ? exts.map((e) => `${name}${e}`) : [name];
  for (const dir of (opts.pathEnv ?? process.env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    for (const n of names) {
      const p = path.resolve(dir, n);
      try {
        if (!fs.statSync(p).isFile()) continue;
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

const realResolver: BinaryResolver = (name) => findOnPath(name);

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

/** Runs `bin` with `args` (spawnSync, no shell, killed after 10 s unless `timeoutMs`). Never throws for a failed run. */
export function runTool(bin: string, args: string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }): ToolResult {
  return (runner ?? spawnTool)(bin, args, opts);
}

/** `name` found on `PATH`, as an absolute path, or undefined. */
export function resolveBinary(name: string): string | undefined {
  return (resolver ?? realResolver)(name);
}
