/**
 * The per-invocation secret file (plan Task 13, Review Focus 5): the secret
 * MCP servers of one launch, with their `${…}` references resolved, in a
 * new `0600` file in the session's `0700` dir. The launcher removes it when
 * the harness exits, on a signal and when the spawn fails.
 *
 * Errors name a reference or a server, never a resolved value.
 */

import fs from "node:fs";
import path from "node:path";
import { runTool } from "../adapters/run-tool.js";
import { MissingSecretError, resolveSecretValue, type SecretReader } from "../manifest/secrets.js";
import { escapeText } from "../review/plan.js";

/** A remote URL that, once resolved, isn't https (or plain http to this machine). Names the server, never the URL. */
export class InsecureUrlError extends Error {
  constructor(public server: string) {
    super(`MCP server '${escapeText(server)}': its url must be https:// (or http:// to localhost or 127.0.0.1) once its references are resolved`);
    this.name = "InsecureUrlError";
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

function allowedUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname));
}

/**
 * A copy of `v` with every string leaf resolved. Missing references are
 * collected in `missing`; each `url` string is checked once resolved, the
 * server named by the `mcpServers` key above it (else the key path).
 */
function render(v: unknown, reader: SecretReader, at: string[], missing: string[], insecure: string[]): unknown {
  if (typeof v === "string") {
    let out: string;
    try {
      out = resolveSecretValue(v, reader);
    } catch (err) {
      if (!(err instanceof MissingSecretError)) throw err;
      missing.push(...err.refs);
      return "";
    }
    if (at[at.length - 1] === "url" && !allowedUrl(out)) {
      const i = at.indexOf("mcpServers");
      insecure.push(i >= 0 && i + 1 < at.length ? at[i + 1] : at.join("."));
    }
    return out;
  }
  if (Array.isArray(v)) return v.map((el, i) => render(el, reader, [...at, String(i)], missing, insecure));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, el] of Object.entries(v)) out[k] = render(el, reader, [...at, k], missing, insecure);
    return out;
  }
  return v;
}

/**
 * Resolves every reference in `json` and writes it to `file`: created with
 * `O_EXCL` (never over an existing file) and mode `0600`, in a parent made
 * (or set to) `0700`. A missing reference (`MissingSecretError`, naming
 * each) or a remote url that isn't https (`InsecureUrlError`) throws before
 * anything is written.
 */
export function writeSecretFile(file: string, json: unknown, reader: SecretReader): void {
  const missing: string[] = [];
  const insecure: string[] = [];
  const rendered = render(json, reader, [], missing, insecure);
  if (missing.length > 0) throw new MissingSecretError([...new Set(missing)]);
  if (insecure.length > 0) throw new InsecureUrlError(insecure[0]);

  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);

  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, JSON.stringify(rendered, null, 2) + "\n");
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw err;
  }
  fs.closeSync(fd);
}

/**
 * Secrets from this machine: env from `process.env`; keychain items through
 * `security find-generic-password -w` (macOS) or `secret-tool lookup`
 * (Linux), run through `runTool`. Anything that doesn't answer is missing.
 */
export function systemSecretReader(): SecretReader {
  return {
    env: (n) => process.env[n],
    keychain: (service, account) => {
      let r;
      if (process.platform === "darwin") {
        r = runTool("security", ["find-generic-password", "-s", service, ...(account === undefined ? [] : ["-a", account]), "-w"]);
      } else if (process.platform === "linux") {
        r = runTool("secret-tool", ["lookup", "service", service, ...(account === undefined ? [] : ["account", account])]);
      } else return undefined;
      if (r.status !== 0) return undefined;
      return r.stdout.replace(/\r?\n$/, "");
    },
  };
}
