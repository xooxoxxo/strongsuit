/**
 * What Codex would load that a suit didn't bring: the owner's skills, MCP
 * servers and plugins, and the repo's AGENTS.md, read from the Codex home,
 * `~/.agents` and the repo. Names only, never values: no env value, command or
 * URL is recorded.
 *
 * Project config (`<dir>/.codex/config.toml`) counts only when the launch
 * directory, or an ancestor up to the repo root, has `trust_level = "trusted"`
 * in the user's `[projects]` table (research §1). A config.toml that doesn't
 * parse is an error, not an empty inventory: what Codex would load from it is
 * unknown, so a launch that hides ambient items can't be planned.
 */

import fs from "node:fs";
import path from "node:path";
import type { AmbientInventory, AmbientItem, EntryPoint, SurfaceKind } from "../../adapter.js";
import { digestOf } from "../../hash.js";
import { homeShown, userHome } from "../../home.js";
import { readToml, type TomlTable } from "../../toml.js";

function isTable(v: unknown): v is TomlTable {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
}

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `$CODEX_HOME` (made absolute) when set, else `~/.codex`. */
export function codexHomeDir(): string {
  const env = process.env.CODEX_HOME;
  return env ? path.resolve(env) : path.join(userHome(), ".codex");
}

/** The nearest ancestor of `cwd` (itself included) holding `.git`, else `cwd`. */
export function repoRoot(cwd: string): string {
  const start = path.resolve(cwd);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

/** Directories from the repo root down to `cwd`, root first. */
export function chain(root: string, cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    dirs.unshift(dir);
    if (dir === root || path.dirname(dir) === dir) return dirs;
  }
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function absent(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A TOML file: undefined when absent. A syntax error throws `TomlSyntaxError`; an unreadable file throws with its path. */
export function readConfig(file: string): TomlTable | undefined {
  try {
    return readToml(file);
  } catch (e) {
    if (absent(e)) return undefined;
    if ((e as NodeJS.ErrnoException).code !== undefined) throw new Error(`cannot read ${file}: ${(e as Error).message}`, { cause: e });
    throw e;
  }
}

/** Sorted non-dot entries of `dir` that are directories (or links to one); empty when absent or unreadable. */
function subdirs(dir: string): string[] {
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return list
    .filter((e) => {
      if (e.name.startsWith(".")) return false;
      if (e.isDirectory()) return true;
      try {
        return e.isSymbolicLink() && fs.statSync(path.join(dir, e.name)).isDirectory();
      } catch {
        return false;
      }
    })
    .map((e) => e.name)
    .sort(byName);
}

function item(surface: SurfaceKind, name: string, source: string, o: { executable: boolean; hideBy?: AmbientItem["hideBy"]; builtin?: boolean }): AmbientItem {
  const it: AmbientItem = { surface, name, source, executable: o.executable, hideable: o.hideBy !== undefined, builtin: o.builtin ?? false };
  if (o.hideBy !== undefined) it.hideBy = o.hideBy;
  return it;
}

/** How a path under the repo is shown: relative to the repo root, `.` for the root itself. */
function inRepo(root: string, p: string): string {
  return path.relative(root, p).split(path.sep).join("/") || ".";
}

/** Skills in `dir`: each subdirectory holding a `SKILL.md`. */
function skillsIn(dir: string, source: string, out: AmbientItem[]): void {
  for (const name of subdirs(dir)) {
    const skillMd = path.join(dir, name, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    // Codex follows a skill's symlinks and may match `skills.config` on the real path: hide both (an extra entry is a no-op).
    const real = realpathOr(skillMd);
    out.push(item("skills", name, source, { executable: false, hideBy: `skillsConfig:${skillMd}${real === skillMd ? "" : `\0${real}`}` }));
  }
}

/**
 * The owner's safety settings a generated home carries (H4): they only
 * restrict, so a suit session is never looser than plain `codex`. A value that
 * would widen the suit (`approval_policy = "never"`, a full-access sandbox,
 * another approvals reviewer) is left out. The suit's profile sits above the
 * base layer, so it still wins on every axis the suit sets.
 */
export function carriedSafety(user: TomlTable): TomlTable {
  const out: TomlTable = {};
  if (typeof user.approval_policy === "string" && user.approval_policy !== "never") out.approval_policy = user.approval_policy;
  if (user.sandbox_mode === "read-only" || user.sandbox_mode === "workspace-write") out.sandbox_mode = user.sandbox_mode;
  if (user.approvals_reviewer === "user") out.approvals_reviewer = "user";
  if (isTable(user.shell_environment_policy)) out.shell_environment_policy = user.shell_environment_policy;
  return out;
}

/** The owner's exec-policy files: `<codex home>/rules/*.rules`, by name. */
export function ownerRuleFiles(codexHome: string): string[] {
  try {
    return fs
      .readdirSync(path.join(codexHome, "rules"), { withFileTypes: true })
      .filter((e) => e.name.endsWith(".rules") && (e.isFile() || e.isSymbolicLink()))
      .map((e) => e.name)
      .sort(byName);
  } catch {
    return [];
  }
}

/** Codex's admin skills folder. `STRONGSUIT_CODEX_ADMIN_SKILLS` moves it, for tests. */
function adminSkillsDir(): string {
  return process.env.STRONGSUIT_CODEX_ADMIN_SKILLS ?? "/etc/codex/skills";
}

/** Whether `dir` (as written or by realpath) has `trust_level = "trusted"` in the user's `[projects]` table. */
export function trusted(projects: unknown, dirs: string[]): boolean {
  if (!isTable(projects)) return false;
  const level = (dir: string) => {
    const entry = projects[dir] ?? projects[realpathOr(dir)];
    return isTable(entry) ? entry.trust_level : undefined;
  };
  return dirs.some((d) => level(d) === "trusted");
}

/**
 * Inventories Codex's ambient config for a launch in `cwd`. The suit's own
 * skill names are not subtracted: compile hides an ambient skill by its full
 * path, so a same-named suit skill stays visible.
 */
export async function codexInventory(_entry: EntryPoint, cwd: string, _suitSkills: string[]): Promise<AmbientInventory> {
  const codexHome = codexHomeDir();
  const root = repoRoot(cwd);
  const dirs = chain(root, cwd);
  const homeSource = homeShown(codexHome);
  const configFile = path.join(codexHome, "config.toml");
  const user = readConfig(configFile) ?? {};
  const items: AmbientItem[] = [];

  // Skills: bundled (.system), the Codex home, ~/.agents, the admin folder, a trusted project's .codex/skills and each repo dir's .agents.
  const bundled = path.join(codexHome, "skills", ".system");
  for (const name of subdirs(bundled)) {
    if (fs.existsSync(path.join(bundled, name, "SKILL.md"))) {
      items.push(item("skills", name, `${homeSource}/skills/.system`, { executable: false, hideBy: "bundledSkills", builtin: true }));
    }
  }
  skillsIn(path.join(codexHome, "skills"), `${homeSource}/skills`, items);
  skillsIn(path.join(userHome(), ".agents", "skills"), "~/.agents/skills", items);
  skillsIn(adminSkillsDir(), "/etc/codex/skills", items);
  // A trusted project's own `.codex/skills` (Repo scope): only its config layer is gated by trust, as for MCP servers.
  if (trusted(user.projects, [...dirs].reverse())) {
    for (const dir of dirs) skillsIn(path.join(dir, ".codex", "skills"), `${inRepo(root, dir) === "." ? "" : inRepo(root, dir) + "/"}.codex/skills`, items);
  }
  for (const dir of dirs) skillsIn(path.join(dir, ".agents", "skills"), `${inRepo(root, dir) === "." ? "" : inRepo(root, dir) + "/"}.agents/skills`, items);

  // MCP servers: the user's config, then trusted project configs root to cwd (a later one wins by name).
  const servers = new Map<string, AmbientItem>();
  const addServers = (doc: TomlTable, source: string) => {
    const table = doc.mcp_servers;
    if (!isTable(table)) return;
    for (const name of Object.keys(table).sort(byName)) {
      servers.set(name, item("mcp", name, source, { executable: true, hideBy: `mcpEnabled:${name}` }));
    }
  };
  addServers(user, `${homeSource}/config.toml`);
  if (trusted(user.projects, [...dirs].reverse())) {
    for (const dir of dirs) {
      const file = path.join(dir, ".codex", "config.toml");
      const doc = readConfig(file);
      if (doc) addServers(doc, inRepo(root, file));
    }
  }
  items.push(...servers.values());

  // Plugins, and the MCP servers they bundle.
  const plugins = user.plugins;
  if (isTable(plugins)) {
    for (const id of Object.keys(plugins).sort(byName)) {
      const p = plugins[id];
      if (!isTable(p) || p.enabled === false) continue;
      items.push(item("skills", `plugin:${id}`, `${homeSource}/config.toml`, { executable: true, hideBy: `pluginEnabled:${id}` }));
      const bundledServers = p.mcp_servers;
      if (!isTable(bundledServers)) continue;
      for (const s of Object.keys(bundledServers).sort(byName)) {
        const cfg = bundledServers[s];
        if (isTable(cfg) && cfg.enabled === false) continue;
        items.push(item("mcp", `${id}/${s}`, `${homeSource}/config.toml`, { executable: true, hideBy: `pluginEnabled:${id}:${s}` }));
      }
    }
  }

  // What the generated home carries of the owner's own (H4): exec-policy rules
  // and safety settings. Never hideable: they only restrict.
  for (const f of ownerRuleFiles(codexHome)) items.push(item("rules", `rules/${f}`, `${homeSource}/rules`, { executable: false }));
  for (const k of Object.keys(carriedSafety(user))) items.push(item("rules", `config.toml: ${k}`, `${homeSource}/config.toml`, { executable: false }));

  // Instructions: each repo dir's AGENTS.md. Never hideable. The Codex home's
  // AGENTS.md and hooks aren't listed: a generated home loads neither.
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, "AGENTS.md"))) items.push(item("rules", "AGENTS.md", inRepo(root, dir), { executable: false }));
  }

  return { items, hash: digestOf(items) };
}
