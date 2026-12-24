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

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hideableNow, type Invocation } from "../adapter.js";
import { adapterFor, DEFAULT_HARNESS } from "../adapters/index.js";
import { HarnessUnavailableError, LaunchRefusedError } from "../adapters/errors.js";
import { testedNote } from "../adapters/versions.js";
import { formatTokens } from "../cost.js";
import type { Harness } from "../manifest/types.js";
import { MissingSecretError } from "../manifest/secrets.js";
import { prepare, type PrepareResult } from "../prepare.js";
import { escapeText } from "../review/plan.js";
import { TomlSyntaxError } from "../toml.js";
import { InsecureUrlError, resolveSecretEnv, sweepStaleSecretFiles, systemSecretReader, writeSecretFile } from "./secret-file.js";
import { processStart, recordSession, removeSessionRecord, sessionById, sessionHome, type SessionRecord } from "./sessions.js";

export interface LaunchOptions {
  spec: string;
  cwd: string;
  /** The harness to launch on (default `claude`). A resume passes the session record's. */
  harness?: Harness;
  /** The caller's arguments for the harness. */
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
 * - `hidden from your <Claude|Codex> config: <n> skills, <n> MCP servers`, when
 *   compile hides any, then `ChatGPT connectors` on Codex (always off, XO-521);
 * - on Codex, the Folder access hint (an untrusted folder);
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

  const harnessName = input.harness === "codex" ? "Codex" : "Claude";
  const hiddenParts: string[] = [];
  if (m.inherit !== "ambient") {
    const hidden = input.ambient.items.filter((it) => !it.builtin && hideableNow(it, input.caps));
    const hiddenSkills = hidden.filter((it) => it.surface === "skills").length;
    const hiddenMcp = hidden.filter((it) => it.surface === "mcp").length;
    if (hiddenSkills + hiddenMcp > 0) hiddenParts.push(`${hiddenSkills} skills`, `${hiddenMcp} MCP servers`);
  }
  // Every Codex suit turns the owner's ChatGPT connectors off (XO-521), whatever `inherit` says.
  if (input.harness === "codex") hiddenParts.push("ChatGPT connectors");
  if (hiddenParts.length > 0) lines.push(`hidden from your ${harnessName} config: ${hiddenParts.join(", ")}`);
  if (input.harness === "codex") lines.push("Codex may show Folder access: press Enter (Open restricted); Esc opens Codex's Agent Command Center, Ctrl-C quits");
  for (const f of r.support.listed) lines.push(escapeText(f.message));
  for (const w of r.warnings) lines.push(escapeText(w));
  if (r.notes.some((n) => n.code === "untested-version")) {
    const note = testedNote(input.harness, r.probe.version);
    if (note !== undefined) lines.push(escapeText(note));
  }
  return lines;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The signals the launcher handles: forwarded to claude while it runs, a clean stop before. */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * SIGINT, SIGTERM and SIGHUP handlers for one launch (ruling R41), installed
 * before the secret file is written. Before the child exists a signal is
 * only recorded (`caught`), and the launcher cleans up instead of spawning;
 * while it runs, each is forwarded to it. Installing a handler also keeps
 * the signal from killing this process before its `finally` removes the
 * secret file. `remove()` takes them all off.
 */
interface SignalGuard {
  caught(): NodeJS.Signals | undefined;
  attach(child: ChildProcess): void;
  remove(): void;
}

function guardSignals(): SignalGuard {
  let child: ChildProcess | undefined;
  let first: NodeJS.Signals | undefined;
  const handlers = SIGNALS.map((sig) => {
    const h = (): void => {
      if (child === undefined) {
        first ??= sig;
        return;
      }
      try {
        child.kill(sig);
      } catch {
        // Already gone.
      }
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  return {
    caught: () => first,
    attach: (c) => {
      child = c;
    },
    remove: () => {
      for (const [sig, h] of handlers) process.off(sig, h);
    },
  };
}

/** The exit code of a process ended by `sig`: `128 + n`. */
const signalCode = (sig: NodeJS.Signals | null): number => 128 + (sig === null ? 0 : (os.constants.signals[sig] ?? 0));

/**
 * Spawns `inv` in the foreground and resolves with its exit code (`128 + n`
 * for signal `n`); rejects when the spawn fails. Attaches the child to
 * `guard`, which forwards later signals to it. A real OS signal is handled
 * on the event loop, and nothing awaits between `guardSignals()` and the
 * spawn, so in practice a signal that arrives meanwhile is handled after the
 * spawn and forwarded; `launchSuit` still checks `guard.caught()` first.
 */
function runChild(inv: Invocation, spawnImpl: typeof spawn, guard: SignalGuard, onSpawn: (pid: number) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(inv.bin, inv.args, { cwd: inv.cwd, env: { ...process.env, ...inv.env }, stdio: "inherit" });
    guard.attach(child);
    let settled = false;
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      resolve(code ?? signalCode(signal));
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
 * after the secret file is removed (and, for a new session, its record and
 * home). The signal handlers are on from before the secret file is written,
 * so a signal can't kill the launcher and leave that file behind. A signal
 * the guard has already caught when the spawn comes up (emitted by code that
 * ran in between) stops the launch the same way, exiting `128 + n` without
 * spawning; a real OS signal is handled on the event loop, after the spawn,
 * and is forwarded to claude.
 */
export async function launchSuit(o: LaunchOptions, spawnImpl: typeof spawn = spawn): Promise<LaunchOutcome> {
  const resume = o.resumeId !== undefined;
  const id = o.resumeId ?? randomUUID();
  const adapter = adapterFor(o.harness ?? DEFAULT_HARNESS);
  try {
    // Secret files an earlier launcher was killed before removing (R53 m2).
    sweepStaleSecretFiles();
  } catch {
    // A cleanup convenience: the launch goes on (fails open).
  }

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
  // A new session's home holds nothing yet: on a stop before the spawn, nothing of it stays.
  const dropNewHome = (): void => {
    if (!existed) fs.rmSync(home, { recursive: true, force: true });
  };

  const cwd = path.resolve(o.cwd);
  const prior = resume ? sessionById(id) : undefined;
  // A harness that names its own sessions has none yet on a new launch; a
  // resume takes the recorded one, or reads the home (a killed launcher recorded none).
  const nativeId = adapter.nativeIdIn === undefined ? id : (prior?.nativeId ?? (resume ? adapter.nativeIdIn(home) : undefined) ?? "");
  const ctx = { sessionId: id, sessionHome: home, cwd, nativeId, resume };
  let inv: Invocation;
  try {
    inv = adapter.invocation(r.compiled, r.input, ctx, r.parsed);
  } catch (err) {
    dropNewHome();
    if (err instanceof LaunchRefusedError) return { kind: "not-launched", reason: "blocked", details: [err.message] };
    if (err instanceof TomlSyntaxError) return { kind: "not-launched", reason: "invalid", details: [escapeText(err.message)] };
    throw err;
  }

  const guard = guardSignals();
  const secretPath = inv.secretFile?.path;
  // What is spawned: `inv`, plus the delivered values once resolved (in memory only, again at every launch and resume).
  let spawnInv = inv;
  let record: SessionRecord | undefined;
  let spawned = false;
  try {
    if (inv.secretFile !== undefined) {
      try {
        writeSecretFile(inv.secretFile.path, inv.secretFile.json, systemSecretReader());
      } catch (err) {
        dropNewHome();
        if (err instanceof MissingSecretError || err instanceof InsecureUrlError) return { kind: "not-launched", reason: "invalid", details: [err.message] };
        throw err;
      }
    }

    if (inv.secretEnv !== undefined) {
      try {
        spawnInv = { ...inv, env: { ...inv.env, ...resolveSecretEnv(inv.secretEnv, systemSecretReader()) } };
      } catch (err) {
        dropNewHome();
        if (err instanceof MissingSecretError || err instanceof InsecureUrlError) return { kind: "not-launched", reason: "invalid", details: [err.message] };
        throw err;
      }
    }

    // The launcher's pid from the first write, so prune keeps the artifact from now on.
    // A resume keeps the session's launchedAt (m1): it is still the session started then.
    const launchedAt = prior?.launchedAt ?? new Date().toISOString();
    const suitRevision = prior?.suitRevision ?? r.input.suit.hash;
    record = { id, suit: o.spec, harness: adapter.harness, cwd, launchedAt, artifactKey: r.compiled.key, suitRevision };
    if (adapter.nativeIdIn !== undefined && nativeId !== "") record.nativeId = nativeId;
    recordSession(withPid(record, process.pid));
    for (const l of bannerLines(r)) o.print(l);
    if (suitRevision !== r.input.suit.hash && adapter.changedSuitNote !== undefined) o.print(adapter.changedSuitNote(r.input.suit.resolved.id));

    const early = guard.caught();
    if (early !== undefined) {
      if (!resume) {
        forgetNewSession(id, dropNewHome);
        record = undefined;
      }
      return { kind: "exited", code: signalCode(early) };
    }
    try {
      const code = await runChild(spawnInv, spawnImpl, guard, (pid) => {
        spawned = true;
        recordSession(withPid(record!, pid));
      });
      return { kind: "exited", code };
    } catch (err) {
      // claude never ran: a new session leaves no record and no home.
      if (!resume && !spawned) {
        forgetNewSession(id, dropNewHome);
        record = undefined;
      }
      throw err;
    }
  } finally {
    guard.remove();
    if (secretPath !== undefined) fs.rmSync(secretPath, { force: true });
    // Only after a run: the id the harness gave the session, and what it left behind.
    if (spawned && record !== undefined) {
      const bound = record.nativeId ?? adapter.nativeIdIn?.(home);
      if (bound !== undefined) record.nativeId = bound;
      for (const l of adapter.afterExit?.(ctx) ?? []) o.print(l);
    }
    // The pid is cleared once claude is gone. A `suit rename` during the run stays.
    if (record !== undefined) recordSession({ ...record, suit: sessionById(id)?.suit ?? record.suit });
  }
}

/** `record` naming process `pid` and when it started (left out when `ps` can't say). */
function withPid(record: SessionRecord, pid: number): SessionRecord {
  const pidStartedAt = processStart(pid);
  return pidStartedAt === undefined ? { ...record, pid } : { ...record, pid, pidStartedAt };
}

/** Removes a new session's record and home: it never ran. */
function forgetNewSession(id: string, dropNewHome: () => void): void {
  removeSessionRecord(id);
  dropNewHome();
}
