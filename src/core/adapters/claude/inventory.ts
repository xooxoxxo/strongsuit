/**
 * What Claude Code loads that a suit didn't bring: the owner's skills,
 * plugins, MCP servers, commands, agents, hooks and user rules, read from
 * `HOME` and the project root. Names only, never values: no env value,
 * command, URL or path is recorded, and sources are shown relative to `~`
 * or the project root.
 *
 * The workspace `CLAUDE.md` is never an item. Managed settings aren't read
 * (milestone 2); they stay in force, because no settings source is dropped.
 */

import fs from "node:fs";
import path from "node:path";
import type { AmbientInventory, AmbientItem, EntryPoint, SurfaceKind } from "../../adapter.js";
import { digestOf } from "../../hash.js";
import { userHome } from "../../home.js";

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The nearest ancestor of `cwd` (itself included) holding `.git`, else `cwd`. */
function projectRoot(cwd: string): string {
  const start = path.resolve(cwd);
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

/** Whether a read error means "not there" (as opposed to there but unreadable). */
function absent(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Sorted entries of `dir`, without dotfiles; none when it doesn't exist, and
 * null when it exists but can't be read (the caller lists it as unreadable).
 */
function entries(dir: string): fs.Dirent[] | null {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (e) {
    return absent(e) ? [] : null;
  }
}

/** A directory, or a symlink to one. */
function isDirEntry(dir: string, e: fs.Dirent): boolean {
  if (e.isDirectory()) return true;
  if (!e.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dir, e.name)).isDirectory();
  } catch {
    return false;
  }
}

/** A file, or a symlink to one. */
function isFileEntry(dir: string, e: fs.Dirent): boolean {
  if (e.isFile()) return true;
  if (!e.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dir, e.name)).isFile();
  } catch {
    return false;
  }
}

interface Place {
  /** Absolute directory. */
  dir: string;
  /** How sources under it are shown: `~` or `` (project-relative). */
  label: string;
}

function shown(place: Place, rel: string): string {
  return place.label === "" ? rel : `${place.label}/${rel}`;
}

type Parsed = { ok: true; doc: Json } | { ok: false; why: "malformed" | "unreadable" } | undefined;

/**
 * A JSON object file: undefined when absent; `ok: false` when it can't be
 * read (permissions, a directory) or isn't a JSON object. The inventory
 * fails open: a bad file is one listed item, never a crash.
 */
function readJson(file: string): Parsed {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return absent(e) ? undefined : { ok: false, why: "unreadable" };
  }
  try {
    const doc: unknown = JSON.parse(text);
    return isObject(doc) ? { ok: true, doc } : { ok: false, why: "malformed" };
  } catch {
    return { ok: false, why: "malformed" };
  }
}

function item(surface: SurfaceKind, name: string, source: string, o: { executable: boolean; hideBy?: AmbientItem["hideBy"]; hideable?: boolean }): AmbientItem {
  const it: AmbientItem = { surface, name, source, executable: o.executable, hideable: o.hideable ?? o.hideBy !== undefined, builtin: false };
  if (o.hideBy !== undefined) it.hideBy = o.hideBy;
  return it;
}

/** A file that can't be read or isn't a JSON object: one listed item on the surface it configures. */
function badFile(surface: SurfaceKind, source: string, why: "malformed" | "unreadable"): AmbientItem {
  return item(surface, `${path.basename(source)} (${why})`, source, { executable: true });
}

/** A directory that exists but can't be read: one listed item, named after it. */
function unreadableDir(surface: SurfaceKind, dir: string, source: string): AmbientItem {
  return item(surface, `${path.basename(dir)} (unreadable)`, source, { executable: false });
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Markdown files under `dir`, recursively, as `a:b` names (Claude's
 * namespacing of subdirectories). A directory symlink is followed unless it
 * leads back to a directory already on the current path (a cycle). An
 * unreadable directory is one name, `<dir> (unreadable)`.
 */
function commandNames(dir: string, prefix = "", ancestors = new Set([realpathOr(dir)])): string[] {
  const list = entries(dir);
  if (list === null) return [`${path.basename(dir)} (unreadable)`];
  const out: string[] = [];
  for (const e of list) {
    const sub = path.join(dir, e.name);
    if (isDirEntry(dir, e)) {
      const real = realpathOr(sub);
      if (ancestors.has(real)) continue;
      ancestors.add(real);
      out.push(...commandNames(sub, `${prefix}${e.name}:`, ancestors));
      ancestors.delete(real);
    } else if (isFileEntry(dir, e) && e.name.endsWith(".md")) out.push(prefix + e.name.slice(0, -3));
  }
  return out;
}

/**
 * Inventories Claude's ambient config for a launch in `cwd`. `suitSkills`
 * names the suit's skills: an ambient skill with one of those names is
 * listed, not hidden, until the recorder check (Task 17) shows how Claude
 * namespaces plugin skills.
 */
export async function claudeInventory(_entry: EntryPoint, cwd: string, suitSkills: string[]): Promise<AmbientInventory> {
  const user: Place = { dir: userHome(), label: "~" };
  const root = projectRoot(cwd);
  const project: Place = { dir: root, label: "" };
  // Launched from HOME itself: its .claude is the user's, read once.
  const places = root === user.dir ? [user] : [user, project];
  const items: AmbientItem[] = [];

  // Skills, one per entry of each skills dir.
  for (const place of places) {
    const dir = path.join(place.dir, ".claude", "skills");
    const source = shown(place, ".claude/skills");
    const list = entries(dir);
    if (list === null) items.push(unreadableDir("skills", dir, source));
    for (const e of list ?? []) {
      if (!isDirEntry(dir, e)) continue;
      if (suitSkills.includes(e.name)) items.push(item("skills", `${e.name} (also loads from ${source})`, source, { executable: false }));
      else items.push(item("skills", e.name, source, { executable: false, hideBy: "skillOverrides" }));
    }
  }

  // Settings files, lowest precedence first: plugins and hooks.
  const settings: { place: Place; rel: string }[] = [
    ...places.map((place) => ({ place, rel: ".claude/settings.json" })),
    { place: project, rel: ".claude/settings.local.json" },
  ];
  const plugins = new Map<string, { on: boolean; source: string }>();
  const hookItems: AmbientItem[] = [];
  for (const { place, rel } of settings) {
    const source = shown(place, rel);
    const parsed = readJson(path.join(place.dir, rel));
    if (parsed === undefined) continue;
    if (!parsed.ok) {
      hookItems.push(badFile("hooks", source, parsed.why));
      continue;
    }
    const enabled = parsed.doc.enabledPlugins;
    if (isObject(enabled)) {
      for (const [id, on] of Object.entries(enabled)) if (typeof on === "boolean") plugins.set(id, { on, source });
    }
    const hooks = parsed.doc.hooks;
    if (isObject(hooks)) {
      for (const [event, groups] of Object.entries(hooks)) {
        if (!Array.isArray(groups)) continue;
        let n = 0;
        for (const g of groups) {
          const list = isObject(g) && Array.isArray(g.hooks) ? g.hooks : [g];
          for (const h of list) {
            const type = isObject(h) && typeof h.type === "string" ? h.type : "unknown";
            n++;
            hookItems.push(item("hooks", `${event} #${n} (${type})`, source, { executable: true }));
          }
        }
      }
    }
  }
  for (const [id, p] of [...plugins].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (p.on) items.push(item("skills", `plugin:${id}`, p.source, { executable: true, hideBy: `enabledPlugins:${id}` }));
  }

  // MCP servers: user and local scope in ~/.claude.json, project scope in .mcp.json.
  const mcpServers = (doc: Json | undefined, source: string) => {
    const servers = doc?.mcpServers;
    if (!isObject(servers)) return;
    for (const name of Object.keys(servers).sort()) items.push(item("mcp", name, source, { executable: true, hideBy: "strictMcp" }));
  };
  const claudeJson = readJson(path.join(user.dir, ".claude.json"));
  if (claudeJson !== undefined && !claudeJson.ok) items.push(badFile("mcp", "~/.claude.json", claudeJson.why));
  if (claudeJson?.ok) {
    mcpServers(claudeJson.doc, "~/.claude.json");
    const projects = claudeJson.doc.projects;
    if (isObject(projects)) {
      const entry = projects[root] ?? projects[realpathOr(root)];
      if (isObject(entry)) mcpServers(entry, "~/.claude.json (this project)");
    }
  }
  const mcpJson = readJson(path.join(root, ".mcp.json"));
  if (mcpJson !== undefined && !mcpJson.ok) items.push(badFile("mcp", ".mcp.json", mcpJson.why));
  if (mcpJson?.ok) mcpServers(mcpJson.doc, ".mcp.json");
  if (!process.env.ANTHROPIC_API_KEY) {
    items.push(item("mcp", "claude.ai connectors (not measured)", "claude.ai", { executable: true }));
  }

  // Commands and agents: listed.
  for (const place of places) {
    const source = shown(place, ".claude/commands");
    for (const name of commandNames(path.join(place.dir, ".claude", "commands"))) items.push(item("commands", name, source, { executable: false }));
  }
  for (const place of places) {
    const dir = path.join(place.dir, ".claude", "agents");
    const source = shown(place, ".claude/agents");
    const list = entries(dir);
    if (list === null) items.push(unreadableDir("agents", dir, source));
    for (const e of list ?? []) {
      if (isFileEntry(dir, e) && e.name.endsWith(".md")) items.push(item("agents", e.name.slice(0, -3), source, { executable: false }));
    }
  }

  items.push(...hookItems);

  // The user's own rules; the workspace CLAUDE.md is never an item.
  if (fs.existsSync(path.join(user.dir, ".claude", "CLAUDE.md"))) items.push(item("rules", "CLAUDE.md", "~/.claude", { executable: false }));

  return { items, hash: digestOf(items) };
}
