/**
 * Codex compile, materialize and validate (M3 chunk C5).
 *
 * Compile is pure (`CompileInput` and the suit's trees only) and writes a
 * sealed artifact. Codex needs a writable `CODEX_HOME` that outlives one
 * launch (resume reads the same home, design §3.3), so the artifact holds the
 * home's *contents* and `materializeCodexHome` puts them in the session's
 * home, adding what depends on the owner's machine (their config, login and
 * trust). Artifact layout:
 *
 *   F/<kind>/<name>/…                   the suit's trees, where `launch` binds them
 *   F/home/<profile>.config.toml        the profile: suit MCP servers, hidden items, permissions
 *   F/home/AGENTS.md                    the suit's rules, then the notice
 *   F/home/skills/<name>/               the suit's skills, copied
 *   F/home/home.json                    what materialize needs: profile name and base switches
 *
 * `<profile>` is the first 12 characters of the artifact key (the input
 * hash). Args are `-p <profile>` and, for `filesystem`, `-s <mode>`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hideableNow, type AdapterOutput, type Note, type ValidationResult } from "../../adapter.js";
import type { CompileInput } from "../../build.js";
import { noticeText } from "../../notice.js";
import { readToml, TomlSyntaxError, writeToml, type TomlTable } from "../../toml.js";
import { walkTree } from "../../tree.js";
import { copyTree } from "../claude/compile.js";
import { offKeys } from "../claude/settings.js";
import { LaunchRefusedError } from "../errors.js";
import { runTool } from "../run-tool.js";
import { DELIVERY_FILE, planDelivery, type DeliveryFile } from "./delivery.js";
import { LOCKED_FEATURES } from "./args.js";
import { carriedSafety, chain, codexHomeDir, ownerRuleFiles, repoRoot, trusted } from "./inventory.js";

export { codexServerSkip } from "./delivery.js";

const HOME_DIR = "home";
const HOME_JSON = "home.json";
const VALIDATE_TIMEOUT_MS = 30_000;
/** The command of a hidden MCP server: it only has to be a valid transport, and the server never starts. */
const HIDDEN_COMMAND = "strongsuit-hidden-mcp-server";
const PROFILE_FILE_RE = /^[0-9a-f]{12}\.config\.toml$/;

const LOGIN_MESSAGE = "log in with file storage or set OPENAI_API_KEY";

function isTable(v: unknown): v is TomlTable {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
}

/** The profile name: the first 12 characters of the artifact key. */
export function codexProfileName(input: Pick<CompileInput, "hash">): string {
  return input.hash.slice(0, 12);
}

/** What `home.json` holds. */
interface HomeInfo {
  profile: string;
  /** The base config turns the bundled skills off. */
  hideBundled: boolean;
  /** `inherit: ambient`: the owner's own MCP servers stay in the base config. */
  inheritAmbient: boolean;
  /** Tools denied on the owner's own servers (`inherit: ambient`), per server: set in the base config. */
  ownerDenied?: Record<string, string[]>;
  /** Names of the variables the launcher puts in Codex's environment: kept out of the shell tool (XO-522). */
  delivered?: string[];
}

/** The suit's rule files in path order, as text ending in a newline. */
function ruleTexts(input: CompileInput, writeDir: string, off: Set<string>): string[] {
  const files: string[] = [];
  for (const name of input.suit.resolved.manifest.rules) {
    if (off.has(`rules:${name}`)) continue;
    for (const e of walkTree(path.join(writeDir, "rules", name))) {
      if (e.type === "file" && e.path.endsWith(".md")) files.push(`${name}/${e.path}`);
    }
  }
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return files.map((rel) => {
    const text = fs.readFileSync(path.join(writeDir, "rules", ...rel.split("/")), "utf8");
    return text.endsWith("\n") ? text : `${text}\n`;
  });
}

/** `mcp__<server>__<tool>`: the server and tool it names. */
export function mcpToolName(name: string): { server: string; tool: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m === null ? undefined : { server: m[1], tool: m[2] };
}

/**
 * The tools Codex can deny, per server: only `mcp__<server>__<tool>` names, on
 * a server the profile defines (a suit server, or an owner server that stays
 * under `inherit: ambient`). Every other name has no Codex setting (H1).
 */
function deniedTools(names: readonly string[], servers: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const n of names) {
    const m = mcpToolName(n);
    if (m === undefined || !servers.includes(m.server)) continue;
    const list = out.get(m.server) ?? [];
    if (!list.includes(m.tool)) list.push(m.tool);
    out.set(m.server, list);
  }
  return out;
}

function sortedDelivery(d: DeliveryFile): DeliveryFile {
  const sort = (o: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { env: sort(d.env), urls: sort(d.urls) };
}

const SANDBOX: Record<string, string> = { "read-only": "read-only", "workspace-write": "workspace-write", full: "danger-full-access" };

/** Compiles `input` into `io.writeDir`; args name no path (the home is the session's). */
export function compileCodex(input: CompileInput, io: { writeDir: string; finalDir: string }): AdapterOutput {
  const W = io.writeDir;
  const m = input.suit.resolved.manifest;
  const off = offKeys(input);
  const notes: Note[] = [];
  const profile = codexProfileName(input);
  const inherit = m.inherit === "ambient";
  fs.mkdirSync(W, { recursive: true });

  // Every tree, used or not: a launch entry may point into a skipped one.
  for (const key of Object.keys(input.suit.trees).sort()) {
    const t = input.suit.trees[key];
    copyTree(t.root, t.name, path.join(W, t.kind, t.name));
  }
  const home = path.join(W, HOME_DIR);
  fs.mkdirSync(home, { recursive: true });
  for (const name of m.skills) {
    if (off.has(`skills:${name}`)) continue;
    const t = Object.values(input.suit.trees).find((x) => x.kind === "skills" && x.name === name);
    if (t !== undefined) copyTree(t.root, t.name, path.join(home, "skills", name));
  }

  const doc: TomlTable = {};
  if (input.model !== undefined) doc.model = input.model;

  // The suit's MCP servers. A `${…}` value never goes in the profile: the launcher delivers it through Codex's environment (delivery.ts).
  const servers: Record<string, TomlTable> = {};
  const plans = planDelivery(m.mcp);
  const delivery: DeliveryFile = { env: {}, urls: {} };
  for (const name of Object.keys(m.mcp)) {
    const key = `mcp:${name}`;
    if (off.has(key)) continue;
    const s = m.mcp[name];
    const plan = plans.get(name)!;
    // The assessment skips these; this holds for a caller that didn't assess.
    if (plan.skip !== undefined) {
      notes.push({ level: "warn", code: "skipped", message: `${key}: ${plan.skip}` });
      continue;
    }
    let entry: TomlTable;
    if (s.transport === "stdio") {
      // Launch entries only, never the manifest's command (adapter.ts).
      if (!Object.hasOwn(input.launch, key)) throw new Error(`codex compile: ${key} has no launch entry`);
      const e = input.launch[key];
      entry = { command: e.command, args: [...e.args] };
      const env = Object.fromEntries(Object.entries(e.env ?? {}).filter(([k]) => !plan.envKeys.includes(k)));
      if (Object.keys(env).length > 0) entry.env = env;
      if (plan.envKeys.length > 0) {
        entry.env_vars = [...plan.envKeys];
        // The launch entry's value is the one that runs (it may name the artifact); it still holds only the template.
        for (const k of plan.envKeys) delivery.env[k] = e.env?.[k] ?? plan.vars[k];
      }
      if (e.cwd !== undefined) entry.cwd = e.cwd;
    } else {
      entry = { url: s.url };
      const literal = Object.fromEntries(Object.entries(s.headers).filter(([h]) => !plan.headers.includes(h)));
      if (Object.keys(literal).length > 0) entry.http_headers = literal;
      if (plan.bearer !== undefined) entry.bearer_token_env_var = plan.bearer;
      if (Object.keys(plan.headerVars).length > 0) entry.env_http_headers = { ...plan.headerVars };
      if (Object.keys(plan.vars).length > 0) delivery.urls[name] = s.url;
      Object.assign(delivery.env, plan.vars);
    }
    servers[name] = entry;
  }

  // What the suit hides from the owner's own Codex.
  let hideBundled = false;
  const skillPaths: string[] = [];
  const plugins: Record<string, TomlTable> = {};
  if (!inherit) {
    for (const it of input.ambient.items) {
      if (it.hideBy === undefined || !hideableNow(it, input.caps)) continue;
      const [mechanism, ...rest] = it.hideBy.split(":");
      const what = rest.join(":");
      if (mechanism === "bundledSkills") hideBundled = true;
      else if (mechanism === "skillsConfig") skillPaths.push(...what.split("\0"));
      else if (mechanism === "mcpEnabled") {
        // A suit server of the same name wins.
        if (!Object.hasOwn(servers, what)) servers[what] = { command: HIDDEN_COMMAND, enabled: false };
      } else if (mechanism === "pluginEnabled") {
        const at = what.lastIndexOf(":");
        const [plugin, server] = at === -1 ? [what, undefined] : [what.slice(0, at), what.slice(at + 1)];
        const p = (plugins[plugin] ??= {});
        if (server === undefined) p.enabled = false;
        else {
          const ms = (p.mcp_servers ??= {}) as Record<string, TomlTable>;
          ms[server] = { enabled: false };
        }
      }
    }
  }
  if (skillPaths.length > 0) doc.skills = { config: [...new Set(skillPaths)].sort().map((p) => ({ path: p, enabled: false })) };
  if (Object.keys(plugins).length > 0) doc.plugins = plugins;

  // Permissions (D4).
  const p = m.permissions;
  const args = ["-p", profile];
  if (p.filesystem !== undefined) args.push("-s", SANDBOX[p.filesystem]);
  if (p.network !== undefined) {
    doc.sandbox_workspace_write = { network_access: p.network === "allow" };
    // Codex searches the web by default (`cached`): that is network access too.
    if (p.network === "deny") doc.web_search = "disabled";
  }
  // Connectors, install suggestions and MCP installs by skills are off in every suit (XO-521). The profile layer beats the owner's base
  // config (measured on 0.173.0), and a caller's `--enable`/`-c` for these is refused in args.ts.
  doc.features = { ...Object.fromEntries(LOCKED_FEATURES.map((f) => [f, false])), ...(p.shell === "deny" ? { shell_tool: false } : {}) };
  // A generated home never offers Codex's update prompt, which runs `npm install -g`.
  doc.check_for_update_on_startup = false;
  if (p.shell !== undefined && p.shell !== "deny" && input.entryPoint !== "headless") doc.approval_policy = p.shell === "prompt" ? "on-request" : "never";
  const suitServers = Object.keys(servers).filter((s) => servers[s].enabled !== false);
  // Under `inherit: ambient` the owner's servers are in the base config: the profile layers `disabled_tools` over them.
  const ownerServers = inherit ? input.ambient.items.flatMap((it) => (it.surface === "mcp" && it.hideBy?.startsWith("mcpEnabled:") ? [it.hideBy.slice("mcpEnabled:".length)] : [])) : [];
  const denied = deniedTools(p.tool_deny ?? [], [...suitServers, ...ownerServers]);
  const ownerDenied: Record<string, string[]> = {};
  for (const [server, tools] of denied) {
    // The profile is validated on its own, so an entry for the owner's server would need a transport of its own (measured on 0.173.0:
    // "invalid transport"). The owner's server is in the base config: materialize adds the denial there.
    if (suitServers.includes(server)) servers[server].disabled_tools = tools;
    else ownerDenied[server] = tools;
  }
  if (Object.keys(servers).length > 0) doc.mcp_servers = servers;

  // Rules: developer_instructions and AGENTS.md; the notice always goes in AGENTS.md.
  const rules = ruleTexts(input, W, off);
  if (rules.length > 0) doc.developer_instructions = rules.join("\n");
  fs.writeFileSync(path.join(home, "AGENTS.md"), [...rules, noticeText(input)].join("\n"));

  fs.writeFileSync(path.join(home, `${profile}.config.toml`), writeToml(doc));
  const delivered = Object.keys(delivery.env).sort();
  const info: HomeInfo = { profile, hideBundled, inheritAmbient: inherit, ownerDenied, delivered };
  fs.writeFileSync(path.join(home, HOME_JSON), JSON.stringify(info, null, 2) + "\n");
  // Templates only (`${…}` text): the launcher resolves them at every launch and resume.
  fs.writeFileSync(path.join(home, DELIVERY_FILE), JSON.stringify(sortedDelivery(delivery), null, 2) + "\n");
  return { args, env: {}, notes };
}

// ------------------------------------------------------------- materialize

/** The owner has no login a generated home can read. */
export class CodexLoginError extends LaunchRefusedError {
  constructor(why: string) {
    super(`${why}: ${LOGIN_MESSAGE}`);
    this.name = "CodexLoginError";
  }
}

/** The variables a compiled artifact has the launcher put in Codex's environment. */
export function deliveredNames(artifactDir: string): string[] {
  return readHomeInfo(artifactDir).delivered ?? [];
}

function readHomeInfo(artifactDir: string): HomeInfo {
  return JSON.parse(fs.readFileSync(path.join(artifactDir, HOME_DIR, HOME_JSON), "utf8")) as HomeInfo;
}

/** Puts the artifact's home files in `home`: the profile, AGENTS.md and the suit's skills; older revisions' go. */
function installHome(artifactDir: string, home: string): void {
  const src = path.join(artifactDir, HOME_DIR);
  fs.mkdirSync(home, { recursive: true });
  for (const f of fs.readdirSync(home)) if (PROFILE_FILE_RE.test(f)) fs.rmSync(path.join(home, f), { force: true });
  // Codex keeps its bundled skills in skills/.system: only the suit's own folders are replaced.
  const skills = path.join(home, "skills");
  if (fs.existsSync(skills)) {
    for (const e of fs.readdirSync(skills, { withFileTypes: true })) {
      if (!e.name.startsWith(".")) fs.rmSync(path.join(skills, e.name), { recursive: true, force: true });
    }
  }
  for (const f of fs.readdirSync(src)) {
    const from = path.join(src, f);
    if (f === HOME_JSON || f === DELIVERY_FILE) continue;
    if (f === "skills") {
      for (const name of fs.readdirSync(from)) copyTree(path.join(from, name), name, path.join(skills, name));
    } else {
      fs.copyFileSync(from, path.join(home, f));
      fs.chmodSync(path.join(home, f), 0o644);
    }
  }
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function readUserConfig(file: string): TomlTable {
  try {
    return readToml(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    throw e;
  }
}

/**
 * `policy` (the owner's `shell_environment_policy`, or an empty one) with each of `names` kept out of the shell tool's environment.
 * It goes in the base, in the form the owner already uses: Codex 0.173.0 forbids a legacy `exclude` list next to `filters`, and a
 * profile layered over the base replaces the base's list (or the other form) instead of adding to it, which would drop the
 * owner's own exclusions (measured, R54). `exclude` wins over `include_only`, and matches names without regard to case.
 */
export function excludeFromShell(policy: TomlTable, names: string[]): TomlTable {
  const out: TomlTable = { ...policy };
  if (isTable(out.filters)) {
    const filters: TomlTable = { ...out.filters };
    for (const n of names) filters[n] = "exclude";
    out.filters = filters;
  } else {
    const exclude = Array.isArray(out.exclude) ? [...(out.exclude as string[])] : [];
    for (const n of names) if (!exclude.some((e) => e.toLowerCase() === n.toLowerCase())) exclude.push(n);
    out.exclude = exclude;
  }
  return out;
}

/** The part of the owner's config a generated home carries over (D8): model and provider, plugins, marketplaces and the launch directory's trust. */
function baseConfig(user: TomlTable, info: HomeInfo, cwd: string): TomlTable {
  const base: TomlTable = {};
  for (const k of ["model", "model_provider", "model_providers", "openai_base_url", "oss_provider", "model_reasoning_effort", "marketplaces", "plugins"]) {
    if (user[k] !== undefined) base[k] = user[k];
  }
  Object.assign(base, carriedSafety(user));
  const delivered = info.delivered ?? [];
  if (delivered.length > 0) base.shell_environment_policy = excludeFromShell(isTable(base.shell_environment_policy) ? base.shell_environment_policy : {}, delivered);
  if (info.inheritAmbient && user.mcp_servers !== undefined) {
    base.mcp_servers = user.mcp_servers;
    for (const [server, tools] of Object.entries(info.ownerDenied ?? {})) {
      const entry = isTable(user.mcp_servers) ? user.mcp_servers[server] : undefined;
      if (isTable(entry) && isTable(base.mcp_servers)) base.mcp_servers = { ...base.mcp_servers, [server]: { ...entry, disabled_tools: [...new Set([...(Array.isArray(entry.disabled_tools) ? (entry.disabled_tools as string[]) : []), ...tools])] } };
    }
  }
  if (isTable(user.projects)) {
    const trust: TomlTable = {};
    for (const dir of chain(repoRoot(cwd), cwd)) {
      for (const key of [dir, realpathOr(dir)]) if (isTable(user.projects[key])) trust[key] = user.projects[key];
    }
    // A directory the owner hasn't trusted gets Codex's trust prompt in every new conversation, and accepting it loads a project
    // config above the suit's profile (H3). `untrusted` keeps that layer out and the prompt away.
    if (!trusted(user.projects, chain(repoRoot(cwd), cwd))) {
      for (const dir of chain(repoRoot(cwd), cwd)) {
        for (const key of [dir, realpathOr(dir)]) if (trust[key] === undefined) trust[key] = { trust_level: "untrusted" };
      }
    }
    if (Object.keys(trust).length > 0) base.projects = trust;
  } else {
    const trust: TomlTable = {};
    for (const dir of chain(repoRoot(cwd), cwd)) for (const key of [dir, realpathOr(dir)]) trust[key] = { trust_level: "untrusted" };
    base.projects = trust;
  }
  if (info.hideBundled) base.skills = { bundled: { enabled: false } };
  return base;
}

/**
 * The owner's exec-policy rules (`rules/*.rules`: forbidden, prompt and allow
 * decisions) go into the generated home as copies. They hold no credentials.
 * The previous copy goes first, so a rule the owner removed is gone on resume.
 */
function installRules(userHome: string, home: string): void {
  const dest = path.join(home, "rules");
  fs.rmSync(dest, { recursive: true, force: true });
  const files = ownerRuleFiles(userHome);
  if (files.length === 0) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const f of files) {
    fs.copyFileSync(path.join(userHome, "rules", f), path.join(dest, f));
    fs.chmodSync(path.join(dest, f), 0o644);
  }
}

/** Where a conversation's generated `CODEX_HOME` is. */
export function generatedHome(sessionHome: string): string {
  return path.join(sessionHome, "codex-home");
}

/**
 * The generated `CODEX_HOME` of one conversation: `<sessionHome>/codex-home`.
 * Run it before every launch and resume: it rewrites the config, profile,
 * AGENTS.md, skills and the auth link, and leaves `sessions/` and everything
 * else Codex keeps there. Throws `CodexLoginError` for a login the home can't
 * read, and `TomlSyntaxError` for a config.toml that doesn't parse.
 * `auth.json` is only ever linked, never read.
 */
export function materializeCodexHome(o: { artifactDir: string; sessionHome: string; cwd: string; userCodexHome?: string }): string {
  const userHome = o.userCodexHome ?? codexHomeDir();
  const user = readUserConfig(path.join(userHome, "config.toml"));
  const authFile = path.join(userHome, "auth.json");
  const hasAuth = fs.existsSync(authFile);
  if (user.cli_auth_credentials_store === "keyring") throw new CodexLoginError("your Codex login is in the system keyring, which a generated home can't read");
  if (!hasAuth && !process.env.OPENAI_API_KEY) throw new CodexLoginError("no Codex login file found and OPENAI_API_KEY isn't set");

  const info = readHomeInfo(o.artifactDir);
  const home = generatedHome(o.sessionHome);
  installHome(o.artifactDir, home);
  fs.writeFileSync(path.join(home, "config.toml"), writeToml(baseConfig(user, info, o.cwd)));
  installRules(userHome, home);

  const link = path.join(home, "auth.json");
  fs.rmSync(link, { force: true });
  if (hasAuth) {
    try {
      fs.symlinkSync(path.resolve(authFile), link);
    } catch (e) {
      // Never fall back to copying the login: the owner's file stays the only copy.
      if ((e as NodeJS.ErrnoException).code === "EPERM") {
        throw new LaunchRefusedError(
          "your system doesn't let strongsuit link your Codex login file into the suit's home, and it never copies a login: " +
            "on Windows turn on Developer Mode or run as administrator, or sign in with OPENAI_API_KEY and no auth.json",
        );
      }
      throw e;
    }
  }
  return home;
}

// ---------------------------------------------------------------- validate

/** A rejection by `codex --strict-config`: the file, line and column it names. */
export class CodexConfigError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly column: number,
    readonly reason: string,
  ) {
    super(`${path.basename(file)}:${line}:${column}: ${reason}`);
    this.name = "CodexConfigError";
  }
}

/** The config error in Codex's output (`<file>:<line>:<col>: <reason>`), if it printed one. */
export function codexConfigError(text: string): CodexConfigError | undefined {
  const m = /^(.+\.toml):(\d+):(\d+): (.+)$/m.exec(text);
  return m === null ? undefined : new CodexConfigError(m[1], Number(m[2]), Number(m[3]), m[4].trimEnd());
}

/**
 * Validates a compiled artifact: the profile parses, and Codex's own
 * `--strict-config` accepts it. `codex --version` exits before it reads any
 * config (0.175.0), so the check runs the bare launch entry with no stdin:
 * Codex loads the config, then stops at "stdin is not a terminal" without a
 * model turn. A config error is a message with file and line; any other
 * outcome than that stop (or a clean exit) is a failure.
 */
export async function validateCodex(dir: string, _out: AdapterOutput, input: CompileInput): Promise<ValidationResult> {
  const problems: string[] = [];
  const profile = codexProfileName(input);
  const profileFile = path.join(dir, HOME_DIR, `${profile}.config.toml`);
  try {
    readToml(profileFile);
  } catch (e) {
    problems.push(e instanceof TomlSyntaxError ? `${path.basename(e.file)}:${e.line}:${e.column}: ${e.message.split(": invalid TOML: ")[1] ?? e.message}` : `${profile}.config.toml: missing or unreadable`);
  }
  if (problems.length > 0) return { kind: "native", ok: false, messages: problems };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-codex-validate-"));
  try {
    installHome(dir, tmp);
    fs.writeFileSync(path.join(tmp, "config.toml"), writeToml(baseConfig({}, readHomeInfo(dir), tmp)));
    const r = runTool(input.harnessBinary, ["--strict-config", "-p", profile], { timeoutMs: VALIDATE_TIMEOUT_MS, env: { ...process.env, CODEX_HOME: tmp } });
    const text = `${r.stderr}\n${r.stdout}`;
    const rejected = codexConfigError(text);
    if (rejected !== undefined) problems.push(rejected.message);
    else if (r.status !== 0 && !/stdin is not a terminal/.test(text)) {
      const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "");
      problems.push(line ?? `codex exited ${r.status ?? "without a status"}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { kind: "native", ok: problems.length === 0, messages: problems };
}
