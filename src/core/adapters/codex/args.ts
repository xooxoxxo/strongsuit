/**
 * The caller's arguments for Codex (M3 C6): which would undo the suit.
 *
 * `-c` is config here, never continue. Arguments that undo any suit are
 * refused by `parseCodexArgs`; those that widen only some suits (an approval
 * policy, a sandbox mode) are found by `wideningArgs`, which assessment runs
 * with the suit's permissions. A refused argument is named by its flag or
 * config key only, never its value: a value may hold a secret.
 */

import type { ParsedArgs } from "../../adapter.js";
import type { Permissions } from "../../manifest/permissions.js";

/** The short aliases that take a value, and their long form (`codex --help`). */
const SHORT: Readonly<Record<string, string>> = {
  c: "--config",
  i: "--image",
  m: "--model",
  p: "--profile",
  s: "--sandbox",
  a: "--ask-for-approval",
  C: "--cd",
};

const TAKES_VALUE = new Set([
  ...Object.values(SHORT),
  "--add-dir",
  "--enable",
  "--disable",
  "--local-provider",
  "--remote",
  "--remote-auth-token-env",
  "--env",
]);

/** `codex --help` commands and their aliases: a caller may only start or resume the TUI. */
const SUBCOMMANDS = new Set(
  (
    "agents exec e review login logout mcp mcp-server plugin app-server remote-control app completion update doctor " +
    "sandbox debug apply a resume queue archive delete migrate-rollouts migrate-nfs-db unarchive fork cloud exec-server features help"
  ).split(" "),
);

export interface CodexToken {
  /** The long flag (a short alias becomes it); undefined for a positional. */
  flag?: string;
  value?: string;
  /** The arguments it came from. */
  raw: string[];
}

/** Reads `args` as Codex's parser does. Arguments after `--` are read too (fail closed). */
export function codexTokens(args: string[]): CodexToken[] {
  const out: CodexToken[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let flag: string;
    let value: string | undefined;
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      flag = eq > 0 ? a.slice(0, eq) : a;
      if (eq > 0) value = a.slice(eq + 1);
    } else if (a.length > 1 && a.startsWith("-") && a !== "--") {
      const long = SHORT[a[1]];
      flag = long ?? a;
      // `-sread-only` and `-s=read-only`: the rest of the token is the value.
      if (long !== undefined && a.length > 2) value = a.slice(a[2] === "=" ? 3 : 2);
    } else {
      out.push({ raw: [a] });
      continue;
    }
    const t: CodexToken = { flag, raw: [a] };
    if (value !== undefined) t.value = value;
    else if (TAKES_VALUE.has(flag) && args[i + 1] !== undefined && !args[i + 1].startsWith("-")) {
      t.value = args[++i];
      t.raw.push(t.value);
      // `--image <FILE>...` takes every following value.
      while (flag === "--image" && args[i + 1] !== undefined && !args[i + 1].startsWith("-")) t.raw.push(args[++i]);
    }
    out.push(t);
  }
  return out;
}

const PERMISSIONS = "skips the suit's permissions; change the suit's permissions instead";
const HOME = "would run outside the home the suit is set up in; it can't be combined with a suit";
const DIRECTORY = "changes the working directory the suit was prepared for; cd there and run 'suit run' instead";
const PROFILE = "is set by the suit; put the setting in the suit instead";
const SESSION = "would lose the suit binding; use 'suit resume' instead";

/** Flags refused for every suit. */
const REFUSED: Readonly<Record<string, string>> = {
  "--dangerously-bypass-approvals-and-sandbox": PERMISSIONS,
  "--yolo": PERMISSIONS,
  "--dangerously-bypass-hook-trust": PERMISSIONS,
  "--approve-for-me": PERMISSIONS,
  "--profile": PROFILE,
  "--ignore-user-config": PROFILE,
  "--cd": DIRECTORY,
  "--worktree": DIRECTORY,
  "--remote": HOME,
  "--cloud": HOME,
  "--env": HOME,
  "--last": SESSION,
  "--all": SESSION,
};

/**
 * Features every suit's profile turns off (XO-521): ChatGPT connectors, install
 * suggestions, and MCP servers a skill asks to install into the home. Like
 * `shell_tool`, a caller can't turn them back on, whatever the suit says.
 */
export const LOCKED_FEATURES: readonly string[] = ["apps", "tool_suggest", "skill_mcp_dependency_install"];

/** The key's segments as Codex reads a dotted path: trimmed, one pair of quotes dropped. */
const segments = (key: string): string[] => key.split(".").map((s) => s.trim().replace(/^(["'])(.*)\1$/, "$2"));

/** The config key a `-c` override sets, when the suit owns it. */
function suitKey(override: string): string | undefined {
  const key = override.split("=")[0].trim();
  const top = key.split(".")[0].trim();
  const [first, feature] = segments(key);
  if (first === "features" && feature !== undefined && LOCKED_FEATURES.includes(feature)) return `features.${feature}`;
  if (top.startsWith("sandbox")) return top;
  if (["mcp_servers", "skills", "plugins", "projects", "profile", "profiles", "developer_instructions"].includes(top)) return top;
  if (["approval_policy", "approvals_reviewer", "default_permissions", "permissions"].includes(top)) return top;
  // The whole `features` table could turn the shell tool back on.
  if (key === "features" || key === "features.shell_tool") return key;
  return undefined;
}

/**
 * The flags of the tested Codex (0.173.0) that a suit session may pass on. Any
 * other flag is refused (M2): a newer Codex may add one that undoes the suit,
 * and a list of known-bad flags can't see it. The refused ones above and the
 * `-c`/`--enable`/`-s` checks still apply to the flags listed here.
 */
const ALLOWED = new Set([
  "--config",
  "--enable",
  "--disable",
  "--image",
  "--model",
  "--oss",
  "--local-provider",
  "--sandbox",
  "--add-dir",
  "--ask-for-approval",
  "--search",
  "--no-alt-screen",
  "--no-daemon",
  "--strict-config",
  "--help",
  "-h",
  "--version",
  "-V",
]);

function refusal(t: CodexToken): ParsedArgs["refused"][number] | undefined {
  const shown = t.raw[0].startsWith("--") ? t.raw[0].split("=")[0] : t.raw[0].slice(0, 2);
  const flag = t.flag!;
  if (Object.hasOwn(REFUSED, flag)) return { arg: shown, message: `${shown} ${REFUSED[flag]}` };
  if (flag === "--sandbox" && t.value === "danger-full-access") return { arg: shown, message: `${shown} danger-full-access ${PERMISSIONS}` };
  if ((flag === "--enable" || flag === "--disable") && t.value === "shell_tool") {
    return { arg: shown, message: `${shown} shell_tool ${PERMISSIONS}` };
  }
  if (flag === "--enable" && t.value !== undefined && LOCKED_FEATURES.includes(t.value.trim())) {
    return { arg: shown, message: `${shown} ${t.value.trim()} ${PROFILE}` };
  }
  const key = flag === "--config" && t.value !== undefined ? suitKey(t.value) : undefined;
  if (key !== undefined) return { arg: shown, message: `${shown} ${key} ${PROFILE}` };
  if (!ALLOWED.has(flag)) return { arg: shown, message: `${shown} isn't a flag a suit session is known to keep safe on codex 0.173.0; run codex without a suit to use it` };
  return undefined;
}

/** Splits the caller's arguments into refused and kept; `exec` isn't exposed (M3), so a run is never headless. */
export function parseCodexArgs(args: string[]): ParsedArgs {
  const refused: ParsedArgs["refused"] = [];
  const kept: string[] = [];
  let positionals = 0;
  for (const t of codexTokens(args)) {
    if (t.flag === undefined) {
      const word = t.raw[0];
      if (word !== "--" && positionals++ === 0 && SUBCOMMANDS.has(word)) {
        refused.push({ arg: word, message: `the codex '${word}' command ${SESSION}` });
        continue;
      }
    } else {
      const r = refusal(t);
      if (r !== undefined) {
        refused.push(r);
        continue;
      }
    }
    kept.push(...t.raw);
  }
  return { refused, kept, headless: false };
}

/** Web search is network access: `-c web_search=…`, `-c tools…`, `-c features.web_search…` and `--enable web_search…` all turn it on, as `--search` does. */
function turnsOnWebSearch(t: CodexToken): boolean {
  if (t.flag === "--enable") return t.value?.startsWith("web_search") ?? false;
  if (t.flag !== "--config" || t.value === undefined) return false;
  const key = t.value.split("=")[0].trim();
  return key.startsWith("web_search") || key === "tools" || key.startsWith("tools.") || key.startsWith("features.web_search");
}

/** The kept arguments that would widen a suit with these permissions, each as a message. */
export function wideningArgs(p: Permissions, args: string[]): string[] {
  const out: string[] = [];
  const widens = (what: string, axis: string): void => {
    out.push(`${what} widens the suit's ${axis} permission; change the suit's permissions instead`);
  };
  for (const t of codexTokens(args)) {
    if (t.flag === "--ask-for-approval" && t.value === "never" && p.shell === "prompt") widens("--ask-for-approval never", "shell");
    else if (t.flag === "--sandbox" && p.filesystem !== undefined) widens("--sandbox", "filesystem");
    else if (t.flag === "--add-dir" && p.filesystem !== undefined && p.filesystem !== "full") widens("--add-dir", "filesystem");
    else if (t.flag === "--search" && p.network === "deny") widens("--search", "network");
    else if (p.network === "deny" && turnsOnWebSearch(t)) widens(t.flag === "--config" ? "-c web search" : `${t.flag} web search`, "network");
  }
  return out;
}
