/**
 * Claude compile and validate (plan Task 11). Compile reads only
 * `CompileInput` and the snapshot trees it names; everything it writes is
 * under `io.writeDir`, and every path it emits is under `io.finalDir` (F):
 *
 *   F/<kind>/<name>/…                    the suit's trees, where `launch` binds them
 *   F/plugin/.claude-plugin/plugin.json  when skills or commands are used
 *   F/plugin/{skills,commands}/<name>    relative links to ../../<kind>/<name>
 *   F/agents.json                        agents from their frontmatter (for audit; the
 *                                        same JSON goes inline in `--agents`, ruling R37)
 *   F/mcp.json                           servers without a secret reference
 *   F/secret-templates.json              servers with one: templates only (Task 12 delivers them)
 *   F/rules.md                           suit rules in path order, then the notice
 *   F/settings.json                      see settings.ts
 *
 * Args are emitted only for flags the probe found (`caps.flags`); a missing
 * `--settings`, `--mcp-config` or `--agents` refuses to compile, since they
 * carry the suit's restrictions, and so does a missing
 * `--append-system-prompt-file` when the suit has rules. `--agents` takes
 * the agents JSON inline: Claude reads a file path there only with `--print`
 * (2.1.336 `--help`, ruling R37).
 */

import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { AdapterOutput, Note, ValidationResult } from "../../adapter.js";
import type { CompileInput } from "../../build.js";
import { noticeText } from "../../notice.js";
import { walkTree } from "../../tree.js";
import { runTool } from "../run-tool.js";
import { CLAUDE_EVENTS, CLAUDE_EVENTS_VERSION, CLAUDE_NATIVE_EVENTS } from "./events.js";
import { CLAUDE_HOOK_TYPES, CLAUDE_PERMISSION_LISTS, CLAUDE_SETTINGS_KEYS, claudeSettings, offKeys } from "./settings.js";

type Json = Record<string, unknown>;

/** Without one of these the suit's settings, servers or agents wouldn't load: compile refuses. */
const NEEDED_FLAGS: readonly string[] = ["--settings", "--mcp-config", "--agents"];
const VALIDATE_TIMEOUT_MS = 30_000;

/** Copied from legacy `materialize.ts`. */
function sanitize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "suit";
}

/** The plugin's name: `suit-` and the sanitized suit id. */
export function pluginName(suitId: string): string {
  return `suit-${sanitize(suitId)}`;
}

function isPlainObject(v: unknown): v is Json {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

/** True when `p` is `dir` or below it. */
function within(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Copies a reviewed tree to `dest`: a directory's entries, or a single-file root as `dest/<name>.md`. */
export function copyTree(root: string, name: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const single = fs.statSync(root).isFile();
  // walkTree refuses a link that leaves the tree, so copied links stay inside it.
  for (const e of walkTree(root, { logicalName: `${name}.md` })) {
    const from = single ? root : path.join(root, ...e.path.split("/"));
    const to = path.join(dest, ...e.path.split("/"));
    if (e.type === "dir") fs.mkdirSync(to, { recursive: true });
    else if (e.type === "symlink") fs.symlinkSync(e.target!, to);
    else {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      fs.chmodSync(to, e.mode === "755" ? 0o755 : 0o644);
    }
  }
}

/** `plugin/<kind>/<name>` → `../../<kind>/<name>`; refuses a link that would leave the artifact. */
function linkInPlugin(writeDir: string, kind: "skills" | "commands", name: string): void {
  const link = path.join(writeDir, "plugin", kind, name);
  const target = path.join("..", "..", kind, name);
  const lands = path.resolve(path.dirname(link), target);
  if (!within(writeDir, lands) || lands === writeDir) throw new Error(`claude compile: plugin/${kind}/${name} would link outside the artifact`);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, "dir");
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** A markdown file's frontmatter (a mapping, else empty) and the body after it. */
function splitFrontmatter(text: string): { fm: Json; body: string } {
  const m = FRONTMATTER_RE.exec(text);
  if (m === null) return { fm: {}, body: text };
  let fm: unknown;
  try {
    fm = parseYaml(m[1]);
  } catch {
    fm = undefined;
  }
  return { fm: isPlainObject(fm) ? fm : {}, body: text.slice(m[0].length) };
}

/** The agent's description file in its copied tree: `<name>.md`, else `AGENT.md`. */
function agentFile(dir: string, name: string): string | undefined {
  return [`${name}.md`, "AGENT.md"].map((f) => path.join(dir, f)).find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

function agentsJson(input: CompileInput, writeDir: string, off: Set<string>, notes: Note[]): Json {
  const out: Json = Object.create(null);
  for (const name of input.suit.resolved.manifest.agents) {
    if (off.has(`agents:${name}`)) continue;
    const file = agentFile(path.join(writeDir, "agents", name), name);
    const { fm, body } = file === undefined ? { fm: {} as Json, body: "" } : splitFrontmatter(fs.readFileSync(file, "utf8"));
    if (typeof fm.description !== "string" || fm.description.trim() === "") {
      notes.push({ level: "warn", code: "skipped", message: `agents:${name}: no description in its frontmatter` });
      continue;
    }
    const agent: Json = { description: fm.description, prompt: body };
    if (typeof fm.tools === "string") {
      const tools = fm.tools.split(",").map((t) => t.trim()).filter((t) => t !== "");
      if (tools.length > 0) agent.tools = tools;
    } else if (Array.isArray(fm.tools)) {
      agent.tools = fm.tools.filter((t): t is string => typeof t === "string");
    }
    if (typeof fm.model === "string" && fm.model !== "") agent.model = fm.model;
    out[name] = agent;
  }
  return out;
}

/** A string anywhere in `v` holding a `${…}` reference. */
function hasReference(v: unknown): boolean {
  if (typeof v === "string") return v.includes("${");
  if (Array.isArray(v)) return v.some(hasReference);
  if (isPlainObject(v)) return Object.values(v).some(hasReference);
  return false;
}

function mcpJson(input: CompileInput, off: Set<string>, notes: Note[]): { servers: Json; templates: Json } {
  const m = input.suit.resolved.manifest;
  const servers: Json = Object.create(null);
  const templates: Json = Object.create(null);
  for (const name of Object.keys(m.mcp)) {
    const key = `mcp:${name}`;
    if (off.has(key)) continue;
    const s = m.mcp[name];
    let entry: Json;
    if (s.transport === "ws") {
      notes.push({ level: "warn", code: "skipped", message: `${key}: ws transport isn't supported on claude` });
      continue;
    } else if (s.transport === "stdio") {
      // Launch entries only, never the manifest's command (adapter.ts).
      if (!Object.hasOwn(input.launch, key)) throw new Error(`claude compile: ${key} has no launch entry`);
      const e = input.launch[key];
      entry = { type: "stdio", command: e.command, args: [...e.args] };
      if (e.env !== undefined) entry.env = { ...e.env };
      // No `cwd`: Claude ignores it (ruling R50); assess reports the loss.
    } else {
      entry = { type: s.transport, url: s.url };
      if (Object.keys(s.headers).length > 0) entry.headers = { ...s.headers };
    }
    if (hasReference(entry)) {
      templates[name] = entry;
      notes.push({ level: "info", code: "secret-server", message: name });
    } else servers[name] = entry;
  }
  return { servers, templates };
}

/** Every `.md` file of the suit's rules, in artifact path order, then the notice. */
function rulesMd(input: CompileInput, writeDir: string, off: Set<string>): string {
  const files: string[] = [];
  for (const name of input.suit.resolved.manifest.rules) {
    if (off.has(`rules:${name}`)) continue;
    for (const e of walkTree(path.join(writeDir, "rules", name))) {
      if (e.type === "file" && e.path.endsWith(".md")) files.push(`${name}/${e.path}`);
    }
  }
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts = files.map((rel) => {
    const text = fs.readFileSync(path.join(writeDir, "rules", ...rel.split("/")), "utf8");
    return text.endsWith("\n") ? text : `${text}\n`;
  });
  return [...parts, noticeText(input)].join("\n");
}

/** Compiles `input` into `io.writeDir`; args name `io.finalDir`. */
export function compileClaude(input: CompileInput, io: { writeDir: string; finalDir: string }): AdapterOutput {
  const W = io.writeDir;
  const F = io.finalDir;
  const m = input.suit.resolved.manifest;
  const has = (f: string): boolean => input.caps.flags.includes(f);
  for (const f of NEEDED_FLAGS) {
    if (!has(f)) throw new Error(`claude compile: this claude lacks ${f}, which the suit needs`);
  }
  const off = offKeys(input);
  const notes: Note[] = [];
  fs.mkdirSync(W, { recursive: true });

  // Every tree, used or not: a launch entry may point into a skipped one.
  for (const key of Object.keys(input.suit.trees).sort()) {
    const t = input.suit.trees[key];
    copyTree(t.root, t.name, path.join(W, t.kind, t.name));
  }

  const inPlugin = (["skills", "commands"] as const).flatMap((kind) => m[kind].filter((n) => !off.has(`${kind}:${n}`)).map((name) => ({ kind, name })));
  const plugin = inPlugin.length > 0 && has("--plugin-dir");
  if (plugin) {
    writeJson(path.join(W, "plugin", ".claude-plugin", "plugin.json"), {
      name: pluginName(input.suit.resolved.id),
      version: `0.0.0-${input.suit.hash.slice(0, 8)}`,
      description: `strongsuit suit ${input.suit.resolved.id}`,
    });
    for (const { kind, name } of inPlugin) linkInPlugin(W, kind, name);
  }

  const agents = agentsJson(input, W, off, notes);
  writeJson(path.join(W, "agents.json"), agents);
  const { servers, templates } = mcpJson(input, off, notes);
  writeJson(path.join(W, "mcp.json"), { mcpServers: servers });
  if (Object.keys(templates).length > 0) writeJson(path.join(W, "secret-templates.json"), templates);
  fs.writeFileSync(path.join(W, "rules.md"), rulesMd(input, W, off));
  writeJson(path.join(W, "settings.json"), claudeSettings(input, F));

  const args: string[] = [];
  if (plugin) args.push("--plugin-dir", path.join(F, "plugin"));
  args.push("--settings", path.join(F, "settings.json"), "--mcp-config", path.join(F, "mcp.json"), "--agents", JSON.stringify(agents));
  if (input.caps.hide.strictMcp && m.inherit !== "ambient" && has("--strict-mcp-config")) args.push("--strict-mcp-config");
  if (has("--append-system-prompt-file")) args.push("--append-system-prompt-file", path.join(F, "rules.md"));
  else if (m.rules.some((n) => !off.has(`rules:${n}`))) {
    throw new Error("claude compile: this claude lacks --append-system-prompt-file, so the suit's rules can't load");
  }
  if (input.model !== undefined) {
    if (has("--model")) args.push("--model", input.model);
    else notes.push({ level: "warn", code: "flag-missing", message: `this claude has no --model; the suit's model ${input.model} isn't set` });
  }
  return { args, env: {}, notes };
}

// ---------------------------------------------------------------- validate

function readJsonFile(dir: string, rel: string, problems: string[]): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    problems.push(`${rel}: ${code === "ENOENT" ? "missing" : "not readable JSON"}`);
    return undefined;
  }
}

/**
 * What a failed `claude plugin validate` said: its stderr lines; else, from
 * stdout (where 2.1.337 prints its report, ruling R39), the `❯` items of each
 * `✘ Found <n> error(s):` section, without the marker; else every `❯` item;
 * else every non-empty stdout line.
 */
export function validatorMessages(stdout: string, stderr: string): string[] {
  const nonEmpty = (t: string): string[] => t.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
  const err = nonEmpty(stderr);
  if (err.length > 0) return err;
  const lines = nonEmpty(stdout);
  const items: string[] = [];
  const errorItems: string[] = [];
  let inErrors = false;
  for (const l of lines) {
    const t = l.trim();
    if (/^[✘⚠✔]/.test(t)) inErrors = /^✘ Found \d+ errors?:/.test(t);
    else if (t.startsWith("❯")) {
      const item = t.slice(1).trim();
      if (item === "") continue;
      items.push(item);
      if (inErrors) errorItems.push(item);
    }
  }
  if (errorItems.length > 0) return errorItems;
  return items.length > 0 ? items : lines;
}

const isStringList = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === "string");
const isStringMap = (v: unknown): boolean => isPlainObject(v) && Object.values(v).every((x) => typeof x === "string");
const shown = (s: string): string => JSON.stringify(s).slice(1, -1);

function checkSettings(doc: unknown, problems: string[]): void {
  const say = (msg: string): void => {
    problems.push(`settings.json: ${msg}`);
  };
  if (!isPlainObject(doc)) return say("not a JSON object");
  for (const k of Object.keys(doc)) if (!CLAUDE_SETTINGS_KEYS.includes(k)) say(`unknown key '${shown(k)}'`);
  if (doc.skillOverrides !== undefined && !(isPlainObject(doc.skillOverrides) && Object.values(doc.skillOverrides).every((v) => v === "off"))) {
    say("skillOverrides must map names to \"off\"");
  }
  if (doc.enabledPlugins !== undefined && !(isPlainObject(doc.enabledPlugins) && Object.values(doc.enabledPlugins).every((v) => typeof v === "boolean"))) {
    say("enabledPlugins must map plugin ids to true or false");
  }
  if (doc.hooks !== undefined) {
    if (!isPlainObject(doc.hooks)) say("hooks must be a mapping");
    else {
      for (const [event, groups] of Object.entries(doc.hooks)) {
        if (!CLAUDE_NATIVE_EVENTS.includes(event)) say(`'${shown(event)}' isn't a Claude hook event on ${CLAUDE_EVENTS_VERSION}`);
        if (!Array.isArray(groups)) {
          say(`hooks.${shown(event)} must be a list of hook groups`);
          continue;
        }
        groups.forEach((g: unknown, i: number) => {
          const at = `hooks.${shown(event)}[${i}]`;
          if (!isPlainObject(g) || !Array.isArray(g.hooks)) return say(`${at}: a hook group needs a 'hooks' list`);
          if (g.matcher !== undefined && typeof g.matcher !== "string") say(`${at}: 'matcher' must be a string`);
          g.hooks.forEach((h: unknown, k: number) => {
            const type = isPlainObject(h) ? h.type : undefined;
            if (typeof type !== "string" || !CLAUDE_HOOK_TYPES.includes(type)) {
              say(`${at}.hooks[${k}]: type '${typeof type === "string" ? shown(type) : String(type)}' isn't command, prompt or agent`);
            } else if (type === "command" && typeof (h as Json).command !== "string") say(`${at}.hooks[${k}]: a command hook needs a 'command'`);
          });
        });
      }
    }
  }
  if (doc.permissions !== undefined) {
    if (!isPlainObject(doc.permissions)) say("permissions must be a mapping");
    else {
      for (const [k, v] of Object.entries(doc.permissions)) {
        if (!(CLAUDE_PERMISSION_LISTS as readonly string[]).includes(k)) say(`permissions: unknown key '${shown(k)}'`);
        else if (!isStringList(v)) say(`permissions.${k} must be a list of strings`);
      }
    }
  }
}

function checkMcp(doc: unknown, problems: string[]): void {
  const say = (msg: string): void => {
    problems.push(`mcp.json: ${msg}`);
  };
  if (!isPlainObject(doc) || Object.keys(doc).join() !== "mcpServers" || !isPlainObject(doc.mcpServers)) return say("must be { \"mcpServers\": { … } }");
  for (const [name, e] of Object.entries(doc.mcpServers)) {
    const at = `mcpServers.${shown(name)}`;
    if (!isPlainObject(e)) {
      say(`${at} must be a mapping`);
      continue;
    }
    if (e.type === "stdio") {
      if (typeof e.command !== "string" || e.command === "") say(`${at}: a stdio server needs a 'command'`);
      if (e.args !== undefined && !isStringList(e.args)) say(`${at}: 'args' must be a list of strings`);
      if (e.env !== undefined && !isStringMap(e.env)) say(`${at}: 'env' must map names to strings`);
      if (e.cwd !== undefined && typeof e.cwd !== "string") say(`${at}: 'cwd' must be a string`);
    } else if (e.type === "http" || e.type === "sse") {
      if (typeof e.url !== "string" || e.url === "") say(`${at}: a ${e.type} server needs a 'url'`);
      if (e.headers !== undefined && !isStringMap(e.headers)) say(`${at}: 'headers' must map names to strings`);
    } else say(`${at}: type '${typeof e.type === "string" ? shown(e.type) : String(e.type)}' isn't stdio, http or sse`);
  }
}

function checkAgents(doc: unknown, problems: string[]): void {
  const say = (msg: string): void => {
    problems.push(`agents.json: ${msg}`);
  };
  if (!isPlainObject(doc)) return say("not a JSON object");
  for (const [name, a] of Object.entries(doc)) {
    const at = shown(name);
    if (!isPlainObject(a)) {
      say(`${at} must be a mapping`);
      continue;
    }
    for (const k of Object.keys(a)) if (!["description", "prompt", "tools", "model"].includes(k)) say(`${at}: unknown key '${shown(k)}'`);
    if (typeof a.description !== "string" || a.description.trim() === "") say(`${at}: 'description' must be a non-empty string`);
    if (typeof a.prompt !== "string") say(`${at}: 'prompt' must be a string`);
    if (a.tools !== undefined && !isStringList(a.tools)) say(`${at}: 'tools' must be a list of strings`);
    if (a.model !== undefined && typeof a.model !== "string") say(`${at}: 'model' must be a string`);
  }
}

function checkPluginJson(doc: unknown, problems: string[]): void {
  if (!isPlainObject(doc) || !["name", "version", "description"].every((k) => typeof doc[k] === "string" && doc[k] !== "")) {
    problems.push("plugin/.claude-plugin/plugin.json: needs a name, a version and a description");
  }
}

/**
 * Validates a compiled artifact in `dir`:
 * - `claude plugin validate <dir>/plugin` must exit 0 when the plugin dir is
 *   there and the probe found the validator (`input.validator` is `native`,
 *   which is also the result's kind); its error lines are the messages
 *   (`validatorMessages`);
 * - shape checks of `settings.json`, `mcp.json`, `agents.json` and
 *   `plugin.json`; every portable hook event of the suit is in
 *   `CLAUDE_EVENTS`;
 * - every flag in `out.args` is in `input.caps.flags`.
 */
export async function validateClaude(dir: string, out: AdapterOutput, input: CompileInput): Promise<ValidationResult> {
  const bin = input.harnessBinary;
  const kind = input.validator;
  const problems: string[] = [];

  const pluginDir = path.join(dir, "plugin");
  const hasPlugin = fs.existsSync(pluginDir);
  if (hasPlugin && kind === "native") {
    const r = runTool(bin, ["plugin", "validate", pluginDir], { timeoutMs: VALIDATE_TIMEOUT_MS });
    if (r.status !== 0) {
      const lines = validatorMessages(r.stdout, r.stderr);
      problems.push(...(lines.length > 0 ? lines : [`claude plugin validate exited ${r.status ?? "without a status"}`]));
    }
  }
  if (hasPlugin) checkPluginJson(readJsonFile(dir, "plugin/.claude-plugin/plugin.json", problems), problems);

  for (const h of input.suit.resolved.manifest.hooks) {
    if (!Object.hasOwn(CLAUDE_EVENTS, h.event)) problems.push(`hook event '${shown(h.event)}' has no Claude event`);
  }
  checkSettings(readJsonFile(dir, "settings.json", problems), problems);
  checkMcp(readJsonFile(dir, "mcp.json", problems), problems);
  checkAgents(readJsonFile(dir, "agents.json", problems), problems);

  for (const a of out.args) {
    if (a.startsWith("-") && !input.caps.flags.includes(a.split("=")[0])) problems.push(`${shown(a)} isn't a flag this claude lists`);
  }
  return { kind, ok: problems.length === 0, messages: problems };
}
