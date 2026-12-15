/**
 * Delivering `${…}` values to Codex's MCP servers (XO-522, rulings R53 to R55).
 *
 * Codex has no launch-time file for them like Claude's session MCP file, and
 * the profile is written to disk, so a value never goes in a config file.
 * Codex reads it from its own process environment instead:
 *
 * - a stdio server's `env.KEY = "…${ref}…"` becomes `KEY` in the process
 *   environment, listed in the server's `env_vars` (Codex passes it through
 *   under the same name) and left out of `env`;
 * - an http server's `Authorization: Bearer ${ref}` becomes a generated
 *   variable named in `bearer_token_env_var`; any other header holding a
 *   reference becomes one named in `env_http_headers`.
 *
 * Compile writes the *templates* (`${…}` text, never a value) next to the
 * profile as `delivery.json`; every launch and resume resolves them again in
 * the launcher and hands the result to the spawned process only.
 */

import type { McpServerV2 } from "../../manifest/types.js";

/** What compile stores in the artifact for the launcher. */
export interface DeliveryFile {
  /** Variable name → its `${…}` template. */
  env: Record<string, string>;
  /** Server name → its url, for each remote server that gets a delivered header: the launcher checks it is https once resolved. */
  urls: Record<string, string>;
}

export const DELIVERY_FILE = "delivery.json";

/** What one server needs delivered. */
export interface ServerPlan {
  /** Why Codex can't be given the server; undefined when it can. */
  skip?: string;
  /** Variable → template, for this server. */
  vars: Record<string, string>;
  /** stdio: the `env` keys that become `env_vars`, in manifest order. */
  envKeys: string[];
  /** http: the variable of the bearer token. */
  bearer?: string;
  /** http: header name → its variable. */
  headerVars: Record<string, string>;
  /** http: every header whose value is delivered (the bearer one and `headerVars`'s), left out of `http_headers`. */
  headers: string[];
}

const hasRef = (v: string): boolean => v.includes("${");

/**
 * Names a delivered variable may not take: Codex's and strongsuit's own, and
 * the two every process needs. A suit that sets one of these from a secret
 * would change how Codex itself runs, not only the server.
 */
const RESERVED_RE = new RegExp(
  "^(CODEX_|OPENAI_|STRONGSUIT_|LD_|DYLD_|NODE_|PYTHON|PERL|RUBY|SSL_CERT_|GIT_)" +
    "|^(PATH|HOME|USER|SHELL|TMPDIR|BASH_ENV|ENV|IFS|GCONV_PATH|SSLKEYLOGFILE|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$",
  "i",
);

const BEARER_RE = /^Bearer\s+/i;

const sanitize = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");

function clear(plan: ServerPlan): void {
  plan.vars = {};
  plan.envKeys = [];
  plan.headerVars = {};
  plan.headers = [];
  delete plan.bearer;
}

/**
 * What each suit server needs, in manifest order. A server is skipped (with
 * the reason) when a reference is in its command, args, cwd or url, when it
 * uses the sse or ws transport, or when a variable it needs is taken: by a
 * name Codex or strongsuit owns, or by an earlier server that needs the same
 * name for another value. The first server to claim a name keeps it.
 * Messages name keys and servers, never a value.
 */
export function planDelivery(mcp: Record<string, McpServerV2>): Map<string, ServerPlan> {
  const plans = new Map<string, ServerPlan>();
  /** Delivered name → its template, for the servers kept so far. */
  const taken = new Map<string, string>();
  const claim = (vars: Record<string, string>): string | undefined => {
    for (const [name, template] of Object.entries(vars)) {
      if (taken.has(name) && taken.get(name) !== template) return name;
    }
    for (const [name, template] of Object.entries(vars)) taken.set(name, template);
    return undefined;
  };

  for (const name of Object.keys(mcp)) {
    const s = mcp[name];
    const plan: ServerPlan = { vars: {}, envKeys: [], headerVars: {}, headers: [] };
    plans.set(name, plan);
    if (s.transport !== "stdio" && s.transport !== "http") {
      plan.skip = `${s.transport} transport isn't supported on codex`;
      continue;
    }
    if (s.transport === "stdio") {
      if (hasRef(s.command) || s.args.some(hasRef) || (s.cwd !== undefined && hasRef(s.cwd))) {
        plan.skip = "a secret reference in command, args or cwd can't be delivered on codex: move it to env";
        continue;
      }
      for (const [key, value] of Object.entries(s.env)) {
        if (!hasRef(value)) continue;
        if (RESERVED_RE.test(key)) {
          plan.skip = `env ${key} is a name codex or strongsuit sets itself, so a secret can't be delivered under it`;
          break;
        }
        plan.envKeys.push(key);
        plan.vars[key] = value;
      }
    } else {
      if (hasRef(s.url)) {
        plan.skip = "a secret reference in the url can't be delivered on codex";
        continue;
      }
      const used = new Set<string>([...taken.keys()]);
      const fresh = (base: string): string => {
        let n = base;
        for (let i = 2; used.has(n); i++) n = `${base}_${i}`;
        used.add(n);
        return n;
      };
      const server = sanitize(name);
      for (const [header, value] of Object.entries(s.headers)) {
        if (!hasRef(value)) continue;
        if (header.toLowerCase() === "authorization" && BEARER_RE.test(value) && hasRef(value.replace(BEARER_RE, ""))) {
          plan.headers.push(header);
          plan.bearer = fresh(`STRONGSUIT_MCP_${server}_TOKEN`);
          plan.vars[plan.bearer] = value.replace(BEARER_RE, "");
        } else {
          plan.headers.push(header);
          const v = fresh(`STRONGSUIT_MCP_${server}_HEADER_${sanitize(header)}`);
          plan.headerVars[header] = v;
          plan.vars[v] = value;
        }
      }
    }
    if (plan.skip !== undefined) {
      clear(plan);
      continue;
    }
    const clash = claim(plan.vars);
    if (clash !== undefined) {
      plan.skip = `${clash} is already delivered to another server for a different value, and codex has one environment for all its servers`;
      clear(plan);
    }
  }
  return plans;
}

/** Why Codex can't be given server `name`; undefined when it can. */
export function codexServerSkip(mcp: Record<string, McpServerV2>, name: string): string | undefined {
  return planDelivery(mcp).get(name)?.skip;
}
