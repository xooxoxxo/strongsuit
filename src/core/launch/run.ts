/**
 * The launcher (plan Task 13): prepares a suit for Claude, prints the
 * banner, writes the per-invocation secret file, records the session, and
 * runs claude in the foreground.
 *
 * Order (P25): prepare; the session home; the invocation; then the secret
 * file, so a missing secret or an insecure URL stops the launch before
 * anything is recorded or spawned. The secret file is removed in a
 * `finally` that covers a normal exit, a signal and a failed spawn.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hideableNow, type Invocation } from "../adapter.js";
import { claudeAdapter } from "../adapters/claude/index.js";
import { HarnessUnavailableError } from "../adapters/claude/probe.js";
import { testedNote } from "../adapters/versions.js";
import { formatTokens } from "../cost.js";
import { MissingSecretError } from "../manifest/secrets.js";
import { prepare, type PrepareResult } from "../prepare.js";
import { escapeText } from "../review/plan.js";
import { InsecureUrlError, systemSecretReader, writeSecretFile } from "./secret-file.js";
import { recordSession, sessionHome, type SessionRecord } from "./sessions.js";

export interface LaunchOptions {
  spec: string;
  cwd: string;
  /** The caller's arguments for claude. */
  args: string[];
  /** Resume this session (its strongsuit id, which is also claude's). */
  resumeId?: string;
  strict?: boolean;
  /** The loss digest the owner consents to (`--allow-degraded-security`). */
  degradedConsent?: string;
  allowUntested?: boolean;
  /** Where the banner goes (the command layer sends it to stderr). */
  print: (l: string) => void;
}

export type LaunchOutcome =
  | { kind: "exited"; code: number }
  | { kind: "not-launched"; reason: "needs-review" | "blocked" | "invalid"; details: string[]; suits?: string[]; lossDigest?: string };

type Prepared = Extract<PrepareResult, { ok: true }>;

/**
 * The banner, one line each, every value escaped:
 * - `wearing <suit>@<hash8> · claude <version> · +<n> skills +<n> MCP · ~<cost> tok`
 *   (the skills and servers that launch; `hash8` is the artifact key's start);
 * - `hidden from your Claude config: <n> skills, <n> MCP servers`, when
 *   compile hides any;
 * - each own-config line (`support.listed`, D8);
 * - each warning, and the untested-version note as `testedNote`.
 */
export function bannerLines(r: Prepared): string[] {
  const { input } = r;
  const m = input.suit.resolved.manifest;
  const skipped = new Set(input.skipped.map((s) => s.key.toLowerCase()));
  const launches = (key: string) => !skipped.has(key.toLowerCase());
  const skills = m.skills.filter((n) => launches(`skills:${n}`)).length;
  const mcp = Object.keys(m.mcp).filter((n) => launches(`mcp:${n}`)).length;
  const lines = [
    `wearing ${escapeText(input.suit.resolved.id)}@${r.compiled.key.slice(0, 8)} · ${input.harness} ${escapeText(r.probe.version)} · +${skills} skills +${mcp} MCP · ${formatTokens(r.cost.tokens)}`,
  ];

  if (m.inherit !== "ambient") {
    const hidden = input.ambient.items.filter((it) => !it.builtin && hideableNow(it, input.caps));
    const hiddenSkills = hidden.filter((it) => it.surface === "skills").length;
    const hiddenMcp = hidden.filter((it) => it.surface === "mcp").length;
    if (hiddenSkills + hiddenMcp > 0) lines.push(`hidden from your Claude config: ${hiddenSkills} skills, ${hiddenMcp} MCP servers`);
  }
  for (const f of r.support.listed) lines.push(escapeText(f.message));
  for (const w of r.warnings) lines.push(escapeText(w));
  if (r.notes.some((n) => n.code === "untested-version")) {
    const note = testedNote(input.harness, r.probe.version);
    if (note !== undefined) lines.push(escapeText(note));
  }
  return lines;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Spawns `inv` in the foreground and resolves with its exit code (`128 + n`
 * for signal `n`); rejects when the spawn fails. SIGINT and SIGTERM sent to
 * this process are forwarded to the child while it runs.
 */
function runChild(inv: Invocation, spawnImpl: typeof spawn, onSpawn: (pid: number) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(inv.bin, inv.args, { cwd: inv.cwd, env: { ...process.env, ...inv.env }, stdio: "inherit" });
    let settled = false;
    const forward = (sig: NodeJS.Signals) => () => {
      try {
        child.kill(sig);
      } catch {
        // Already gone.
      }
    };
    const onInt = forward("SIGINT");
    const onTerm = forward("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      return true;
    };
    child.once("error", (err) => {
      if (settle()) reject(err);
    });
    child.once("exit", (code, signal) => {
      if (!settle()) return;
      resolve(code ?? 128 + (signal === null ? 0 : (os.constants.signals[signal] ?? 0)));
    });
    if (child.pid !== undefined) {
      try {
        onSpawn(child.pid);
      } catch {
        // The pid only keeps the artifact from prune; the launch goes on (a convenience fails open).
      }
    }
  });
}

/**
 * Launches `o.spec` on Claude: a new session (a fresh UUID), or `resumeId`.
 * Returns `not-launched` when prepare doesn't give an artifact, Claude isn't
 * runnable, or a secret is missing or would go to an insecure URL; nothing
 * spawns then. Otherwise returns claude's exit code. A failed spawn throws,
 * after the secret file is removed.
 */
export async function launchSuit(o: LaunchOptions, spawnImpl: typeof spawn = spawn): Promise<LaunchOutcome> {
  const resume = o.resumeId !== undefined;
  const id = o.resumeId ?? randomUUID();
  const adapter = claudeAdapter();

  let r: PrepareResult;
  try {
    r = await prepare({
      spec: o.spec,
      adapter,
      cwd: o.cwd,
      args: o.args,
      resume,
      flags: { strict: o.strict, degradedConsent: o.degradedConsent, allowUntested: o.allowUntested },
    });
  } catch (err) {
    if (err instanceof HarnessUnavailableError) return { kind: "not-launched", reason: "blocked", details: [err.message] };
    throw err;
  }
  if (!r.ok) {
    if (r.reason === "needs-review") return { kind: "not-launched", reason: r.reason, details: r.details, suits: r.suits };
    return r.lossDigest === undefined
      ? { kind: "not-launched", reason: r.reason, details: r.details }
      : { kind: "not-launched", reason: r.reason, details: r.details, lossDigest: r.lossDigest };
  }

  // The session home, 0700.
  let home: string;
  try {
    home = sessionHome(id);
  } catch (err) {
    return { kind: "not-launched", reason: "invalid", details: [message(err)] };
  }
  const existed = fs.existsSync(home);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if ((fs.statSync(home).mode & 0o777) !== 0o700) fs.chmodSync(home, 0o700);

  const cwd = path.resolve(o.cwd);
  const inv = adapter.invocation(r.compiled, r.input, { sessionId: id, sessionHome: home, cwd, nativeId: id, resume }, r.parsed);
  const secretPath = inv.secretFile?.path;
  if (inv.secretFile !== undefined) {
    try {
      writeSecretFile(inv.secretFile.path, inv.secretFile.json, systemSecretReader());
    } catch (err) {
      // A new session's home is still empty: nothing of it stays.
      if (!existed) fs.rmSync(home, { recursive: true, force: true });
      if (err instanceof MissingSecretError || err instanceof InsecureUrlError) return { kind: "not-launched", reason: "invalid", details: [err.message] };
      throw err;
    }
  }

  let record: SessionRecord | undefined;
  let pidRecorded = false;
  try {
    record = { id, suit: o.spec, harness: adapter.harness, cwd, launchedAt: new Date().toISOString(), artifactKey: r.compiled.key };
    recordSession(record);
    for (const l of bannerLines(r)) o.print(l);
    const code = await runChild(inv, spawnImpl, (pid) => {
      recordSession({ ...record!, pid });
      pidRecorded = true;
    });
    return { kind: "exited", code };
  } finally {
    if (secretPath !== undefined) fs.rmSync(secretPath, { force: true });
    if (record !== undefined && pidRecorded) recordSession(record);
  }
}
