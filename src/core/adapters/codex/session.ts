/**
 * One Codex conversation (M3 C6): the process a launch or resume spawns,
 * which thread it is, and the checks around it.
 *
 * Every conversation has its own generated `CODEX_HOME` (compile.ts), so its
 * thread is read from that home's rollout files only, never from whichever
 * file is newest anywhere (research §4). Codex names the thread itself, so
 * the launcher learns it after the run.
 */

import fs from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
import type { Invocation, ParsedArgs, SessionContext } from "../../adapter.js";
import type { CompileInput } from "../../build.js";
import type { CompileResult } from "../../compile.js";
import { digestOf } from "../../hash.js";
import { escapeText } from "../../review/plan.js";
import type { TomlTable } from "../../toml.js";
import { LaunchRefusedError } from "../errors.js";
import { codexTokens } from "./args.js";
import { generatedHome, materializeCodexHome } from "./compile.js";
import { chain, codexHomeDir, readConfig, repoRoot, trusted } from "./inventory.js";

const BINDING_FILE = "codex-binding.json";
const ROLLOUT_RE = /^rollout-.*\.jsonl$/;
/** A thread id goes into argv: never one that reads as an option. */
const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LOCAL_PROVIDERS = ["ollama", "lmstudio"];

function isTable(v: unknown): v is TomlTable {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
}

// ------------------------------------------------------------------ threads

function rolloutFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return rolloutFiles(p);
    return e.isFile() && ROLLOUT_RE.test(e.name) ? [p] : [];
  });
}

/** The file's first line, read in pieces: a rollout grows with the conversation. */
function firstLine(file: string): string {
  const fd = fs.openSync(file, "r");
  try {
    const parts: Buffer[] = [];
    const chunk = Buffer.alloc(64 * 1024);
    for (let n = fs.readSync(fd, chunk); n > 0; n = fs.readSync(fd, chunk)) {
      const end = chunk.subarray(0, n).indexOf("\n");
      parts.push(Buffer.from(chunk.subarray(0, end === -1 ? n : end)));
      if (end !== -1) break;
    }
    return Buffer.concat(parts).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The thread this conversation started: the earliest rollout in its home.
 * Later ones are subagents or threads opened inside the TUI.
 */
function threadOf(sessionHome: string): { id: string; provider?: string } | undefined {
  const files = rolloutFiles(path.join(generatedHome(sessionHome), "sessions"));
  // The name starts with the time the thread started.
  files.sort((a, b) => (path.basename(a) < path.basename(b) ? -1 : 1));
  for (const file of files) {
    try {
      const rec = JSON.parse(firstLine(file)) as { type?: unknown; payload?: { id?: unknown; model_provider?: unknown } };
      const id = rec.payload?.id;
      if (rec.type !== "session_meta" || typeof id !== "string" || !THREAD_ID_RE.test(id)) continue;
      const provider = rec.payload?.model_provider;
      return typeof provider === "string" ? { id, provider } : { id };
    } catch {
      // Not a rollout we can read: look at the next.
    }
  }
  return undefined;
}

export function codexThreadId(sessionHome: string): string | undefined {
  return threadOf(sessionHome)?.id;
}

// ----------------------------------------------------------------- provider

/** `a` with `b` laid over it, table by table. */
function merge(a: TomlTable, b: TomlTable): TomlTable {
  const out: TomlTable = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    out[k] = isTable(prev) && isTable(v) ? merge(prev, v) : v;
  }
  return out;
}

/** One `-c key=value` as a table; a value that isn't TOML is a string, as Codex reads it. */
function override(text: string): TomlTable {
  const eq = text.indexOf("=");
  if (eq < 0) return {};
  const raw = text.slice(eq + 1).trim();
  let value: unknown;
  try {
    value = parse(`v = ${raw}`).v;
  } catch {
    value = raw;
  }
  return text
    .slice(0, eq)
    .trim()
    .split(".")
    .reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as TomlTable;
}

/** The config one run would use: the owner's, then a trusted project's, then the caller's `-c`. */
function effectiveConfig(cwd: string, args: string[]): TomlTable {
  const user = readConfig(path.join(codexHomeDir(), "config.toml")) ?? {};
  let config = user;
  const dirs = chain(repoRoot(cwd), cwd);
  if (trusted(user.projects, dirs)) for (const d of dirs) config = merge(config, readConfig(path.join(d, ".codex", "config.toml")) ?? {});
  for (const t of codexTokens(args)) if (t.flag === "--config" && t.value !== undefined) config = merge(config, override(t.value));
  return config;
}

interface Binding {
  provider: string;
  /** A digest of the provider's base URL: the URL itself may carry a secret. */
  endpoint: string;
}

/** The provider and endpoint this run would send the conversation to. */
function bindingFor(cwd: string, args: string[]): Binding {
  const config = effectiveConfig(cwd, args);
  const tokens = codexTokens(args);
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const local = tokens.find((t) => t.flag === "--local-provider")?.value;
  const oss = tokens.some((t) => t.flag === "--oss") ? (str(config.oss_provider) ?? "oss") : undefined;
  const provider = local ?? oss ?? str(config.model_provider) ?? "openai";
  const table = isTable(config.model_providers) ? config.model_providers[provider] : undefined;
  const url = (isTable(table) ? str(table.base_url) : undefined) ?? (provider === "openai" ? (str(config.openai_base_url) ?? process.env.OPENAI_BASE_URL) : undefined) ?? "";
  return { provider, endpoint: digestOf(url) };
}

function storedBinding(sessionHome: string): Binding | undefined {
  try {
    const b = JSON.parse(fs.readFileSync(path.join(sessionHome, BINDING_FILE), "utf8")) as Binding;
    return typeof b.provider === "string" && typeof b.endpoint === "string" ? b : undefined;
  } catch {
    return undefined;
  }
}

const fresh = (suit: string): string => `start a fresh thread with 'suit run ${escapeText(suit)} codex'`;

/** Refuses a resume that would send the thread's history to another provider or endpoint (design §5). */
function checkSameProvider(sessionHome: string, now: Binding, suit: string): void {
  const before = storedBinding(sessionHome);
  const was = threadOf(sessionHome)?.provider ?? before?.provider;
  if (was === undefined) return;
  // `--oss` with no configured choice: Codex picks one of the local providers.
  const same = was === now.provider || (now.provider === "oss" && LOCAL_PROVIDERS.includes(was));
  if (!same) {
    throw new LaunchRefusedError(
      `this thread runs on model provider '${escapeText(was)}', and this resume would use '${escapeText(now.provider)}': ` +
        `a provider change is unsupported on the same Codex thread. For the new provider, ${fresh(suit)}`,
    );
  }
  if (before !== undefined && before.provider === now.provider && before.endpoint !== now.endpoint) {
    throw new LaunchRefusedError(
      `model provider '${escapeText(now.provider)}' now points at a different endpoint than this thread started on, ` +
        `so its history isn't sent there. Restore the endpoint, or ${fresh(suit)}`,
    );
  }
}

// --------------------------------------------------------------- invocation

/**
 * The process one launch spawns, after (re)building the conversation's home:
 * `CODEX_HOME` set to it, then `-p <profile>` (and `-s`) and the caller's
 * kept args; a resume is `codex resume <threadId> …` in the same home.
 * Throws `LaunchRefusedError` for a resume with no thread or another
 * provider, and for a login the home can't read.
 */
export function codexInvocation(compiled: CompileResult, input: CompileInput, ctx: SessionContext, parsed: ParsedArgs): Invocation {
  const suit = input.suit.resolved.id;
  const binding = bindingFor(ctx.cwd, parsed.kept);
  if (ctx.resume) {
    if (ctx.nativeId === "") throw new LaunchRefusedError(`this session has no Codex thread to resume: ${fresh(suit)}`);
    checkSameProvider(ctx.sessionHome, binding, suit);
  }
  const home = materializeCodexHome({ artifactDir: compiled.artifactDir, sessionHome: ctx.sessionHome, cwd: ctx.cwd });
  if (!ctx.resume) fs.writeFileSync(path.join(ctx.sessionHome, BINDING_FILE), `${JSON.stringify(binding)}\n`, { mode: 0o600 });
  return {
    bin: input.harnessBinary,
    args: [...(ctx.resume ? ["resume", ctx.nativeId] : []), ...compiled.args, ...parsed.kept],
    env: { CODEX_HOME: home, STRONGSUIT_SESSION_ID: ctx.sessionId, STRONGSUIT_SUIT: suit },
    cwd: ctx.cwd,
  };
}

/** What to say on a resume whose suit differs from the one the thread started with. */
export function codexChangedSuitNote(suit: string): string {
  return (
    `the suit changed since this thread started: old instructions and skill descriptions stay in this thread's history. ` +
    `To clear them, ${fresh(suit)}`
  );
}

/**
 * After Codex exits: whether it left something to resume, and the login
 * guard. A token refresh might replace the `auth.json` link with a plain
 * file, leaving the owner's own login behind. Nothing is read or copied.
 */
export function codexAfterExit(ctx: SessionContext): string[] {
  const out: string[] = [];
  if (codexThreadId(ctx.sessionHome) === undefined) out.push("codex recorded no thread in this session, so there is nothing to resume");
  // With no login file of the owner's, the home never had a link.
  if (fs.existsSync(path.join(codexHomeDir(), "auth.json"))) {
    let linked = false;
    try {
      linked = fs.lstatSync(path.join(generatedHome(ctx.sessionHome), "auth.json")).isSymbolicLink();
    } catch {
      // Gone: the link was removed.
    }
    if (!linked) {
      out.push("warning: codex replaced the login link in this session's home, so your own login may be out of date: run 'codex login' in your own Codex home");
    }
  }
  return out;
}
