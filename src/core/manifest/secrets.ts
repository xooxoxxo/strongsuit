/**
 * Secret references (`${ENV_NAME}`, `${keychain:<service>[/<account>]}`) and
 * literal-secret detection in a v2 manifest.
 *
 * Nothing here ever puts a secret value in an error, warning or reason: messages
 * name a field path or a reference, never the string that carries it.
 */

import { hookOccurrenceIds } from "./hooks.js";
import { HARNESSES, ManifestError, type ManifestV2 } from "./types.js";

export type SecretRef = { kind: "env"; name: string } | { kind: "keychain"; service: string; account?: string };

/** A malformed `${…}` reference. The message never contains the value it was found in. */
export class SecretRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretRefError";
  }
}

/** A reference with no value at launch. Names only the reference, never any resolved value. */
export class MissingSecretError extends Error {
  constructor(public refs: string[]) {
    super(`missing secret${refs.length === 1 ? "" : "s"}: ${refs.join(", ")}`);
    this.name = "MissingSecretError";
  }
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// No whitespace, braces or `$`; the service also has no `/` (it splits off the account).
const KEYCHAIN_SERVICE_RE = /^[^\s{}$/]+$/;
const KEYCHAIN_ACCOUNT_RE = /^[^\s{}$]+$/;

type Part = { lit: string } | { ref: SecretRef; raw: string };

/** Splits a value into literal text and references; throws SecretRefError on a malformed one. */
function splitRefs(value: string): Part[] {
  const parts: Part[] = [];
  let pos = 0;
  let n = 0;
  for (let i = value.indexOf("${"); i !== -1; i = value.indexOf("${", pos)) {
    n++;
    if (i > pos) parts.push({ lit: value.slice(pos, i) });
    const end = value.indexOf("}", i + 2);
    if (end === -1) throw new SecretRefError(`unterminated '\${' (reference ${n})`);
    const body = value.slice(i + 2, end);
    if (body === "") throw new SecretRefError(`empty '\${}' (reference ${n})`);
    parts.push({ ref: parseRefBody(body, n), raw: value.slice(i, end + 1) });
    pos = end + 1;
  }
  if (pos < value.length) parts.push({ lit: value.slice(pos) });
  return parts;
}

function parseRefBody(body: string, n: number): SecretRef {
  if (body.startsWith("keychain:")) {
    const rest = body.slice("keychain:".length);
    const slash = rest.indexOf("/");
    const service = slash === -1 ? rest : rest.slice(0, slash);
    if (!KEYCHAIN_SERVICE_RE.test(service)) {
      throw new SecretRefError(`reference ${n}: '\${keychain:<service>[/<account>]}' needs a service name`);
    }
    if (slash === -1) return { kind: "keychain", service };
    const account = rest.slice(slash + 1);
    if (!KEYCHAIN_ACCOUNT_RE.test(account)) {
      throw new SecretRefError(`reference ${n}: the keychain account after '/' is empty or invalid`);
    }
    return { kind: "keychain", service, account };
  }
  if (!ENV_NAME_RE.test(body)) {
    throw new SecretRefError(`reference ${n}: not a valid env name (letters, digits, '_'; not starting with a digit)`);
  }
  return { kind: "env", name: body };
}

/** Every `${…}` reference in `value`, in order. Throws SecretRefError on `${}`, `${keychain:}`, a bad env name. */
export function parseSecretRefs(value: string): SecretRef[] {
  const refs: SecretRef[] = [];
  for (const p of splitRefs(value)) if ("ref" in p) refs.push(p.ref);
  return refs;
}

/** parseSecretRefs as a manifest check: a malformed ref becomes a ManifestError naming `field`, never the value. */
export function checkSecretRefs(value: string, field: string, file: string): SecretRef[] {
  try {
    return parseSecretRefs(value);
  } catch (e) {
    if (e instanceof SecretRefError) throw new ManifestError(file, field, `${field}: ${e.message}`);
    throw e;
  }
}

/**
 * Known token forms. Minimum lengths sit at or below real tokens (ghp_ tokens
 * are 36 characters after the prefix) so shortened test values still match.
 * No `g` flag: `.test` keeps no state between calls.
 */
export const TOKEN_PATTERN = new RegExp(
  "(?<![A-Za-z0-9_-])(?:" +
    [
      "sk-[A-Za-z0-9_-]{20,}",
      "gh[pousr]_[A-Za-z0-9]{30,}",
      "github_pat_[A-Za-z0-9_]{22,}",
      "xox[abposr]-[A-Za-z0-9-]{10,}",
      "AKIA[0-9A-Z]{16}",
      "AIza[0-9A-Za-z_-]{35}",
      "eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]+",
    ].join("|") +
    ")",
);

const SECRET_WORDS = "TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|AUTHORIZATION|CREDENTIALS?|COOKIE";
/** The brief's base rule, applied to the key's words joined by `_`. */
const SECRET_KEY_RE = new RegExp(`(^|[_-])(${SECRET_WORDS})($|[_-])`, "i");
const SECRET_WORD_RE = new RegExp(`^(${SECRET_WORDS})$`, "i");
/** Run-together compounds that count as one secret word: `apikey`, `APIKEY`. */
const COMPOUND_RE = /^(apikey|accesstoken|authtoken|clientsecret|password|passwd)$/i;
/** A key ending in one of these names where a secret lives, not the secret: `TOKEN_FILE`, `bearer_token_env_var`. */
const NOT_SECRET_LAST_RE = /^(env|var|file|path|method|store|limit)$/i;

/** Splits a key into words on `_`, `-`, `.`, spaces and camelCase (`APIKey` -> API, Key). */
function keyWords(key: string): string[] {
  return key
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .split(/[_\-.\s]+/)
    .filter((w) => w !== "");
}

function isSecretWord(w: string): boolean {
  return SECRET_WORD_RE.test(w) || COMPOUND_RE.test(w);
}

/** A key naming a secret anywhere in it (`GITHUB_TOKEN`, `X-Api-Key`, `clientSecret`), minus the exclusions. */
function isSecretKey(key: string): boolean {
  if (key.toLowerCase() === "env_key") return false;
  const words = keyWords(key);
  if (words.length === 0 || NOT_SECRET_LAST_RE.test(words[words.length - 1])) return false;
  return SECRET_KEY_RE.test(words.join("_")) || words.some(isSecretWord);
}

/** A name whose last word is a secret word: `--api-key`, `token`, `DB_PASSWORD`; not `--key-file`, `token_limit`. */
function isSecretName(name: string): boolean {
  const words = keyWords(name);
  return words.length > 0 && isSecretWord(words[words.length - 1]);
}

// Stands in for a reference while scanning, so `--token ${T} next` stays clean.
const REF_MARK = "\u0001";
const URL_USERINFO_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/([^\s/?#@'"]*):([^\s/?#@'"]*)@/g;
// A value never starts with `-` (another flag) or a shell operator (`<`, `>`, `|`, `&`, `;`).
const FLAG_VALUE_RE = /(?:^|[\s'"])--?([A-Za-z0-9][A-Za-z0-9_-]*)(?:=|\s+)(?![-<>|&;])([^\s'"]+)/g;
const ENV_ASSIGN_RE = /(?:^|[\s'"])([A-Za-z_][A-Za-z0-9_]*)=(?![-<>|&;])([^\s'"]+)/g;
const QUERY_PARAM_RE = /[?&]([A-Za-z0-9_.-]+)=([^&#\s'"]+)/g;
const HEADER_RE = /(?:^|['"])\s*([A-Za-z][A-Za-z0-9-]*):[ \t]+([^'"\n]*)/g;
const FLAG_RE = /^--?([A-Za-z0-9][A-Za-z0-9_-]*)$/;
const NOT_A_VALUE_RE = /^[-<>|&;]/;

/** Replaces each well-formed reference; malformed `${` text (only possible in x blocks) stays literal. */
function replaceRefs(value: string, by: string): string {
  try {
    return splitRefs(value)
      .map((p) => ("ref" in p ? by : p.lit))
      .join("");
  } catch {
    return value;
  }
}

function hasLiteral(s: string): boolean {
  return s.split(REF_MARK).join("").trim() !== "";
}

/** Key-name rule on a marked value: a literal part remains once refs and a leading `Bearer `/`Basic ` are removed. */
function literalUnderSecretKey(marked: string): boolean {
  return hasLiteral(marked.trim().replace(/^(Bearer|Basic)\b\s*/i, ""));
}

function embeddedSecretName(marked: string): boolean {
  for (const re of [FLAG_VALUE_RE, ENV_ASSIGN_RE, QUERY_PARAM_RE]) {
    for (const m of marked.matchAll(re)) {
      if (isSecretName(m[1]) && hasLiteral(m[2])) return true;
    }
  }
  for (const m of marked.matchAll(HEADER_RE)) {
    if (isSecretKey(m[1]) && literalUnderSecretKey(m[2])) return true;
  }
  return false;
}

export interface LiteralSecret {
  path: string;
  owner: string;
  reason: "key-name" | "token-pattern" | "url-userinfo";
}

interface Ctx {
  /** Nearest object key above the value. */
  key: string | undefined;
  /** For an array element: the element before it. */
  prev: unknown;
}

function classify(value: string | number, ctx: Ctx): LiteralSecret["reason"] | undefined {
  if (typeof value === "number") {
    // Numbers only under a key whose last word is a secret word: not `token_limit`.
    return ctx.key !== undefined && isSecretKey(ctx.key) && isSecretName(ctx.key) ? "key-name" : undefined;
  }
  const marked = replaceRefs(value, REF_MARK);
  if (ctx.key !== undefined && isSecretKey(ctx.key) && literalUnderSecretKey(marked)) return "key-name";
  if (TOKEN_PATTERN.test(marked)) return "token-pattern";
  for (const m of marked.matchAll(URL_USERINFO_RE)) {
    if (hasLiteral(m[2])) return "url-userinfo";
  }
  if (typeof ctx.prev === "string") {
    const flag = FLAG_RE.exec(ctx.prev);
    if (flag && isSecretName(flag[1]) && !NOT_A_VALUE_RE.test(marked) && hasLiteral(marked)) return "key-name";
  }
  if (embeddedSecretName(marked)) return "key-name";
  return undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

type Visit = (path: string, owner: string, value: string | number, ctx: Ctx, set: (v: string) => void) => void;

/** Depth-first walk under `value`; calls `visit` for each string and number, with a setter on its container. */
function walkValue(value: unknown, path: string, owner: string, ctx: Ctx, set: (v: string) => void, visit: Visit): void {
  if (typeof value === "string" || typeof value === "number") {
    visit(path, owner, value, ctx, set);
  } else if (Array.isArray(value)) {
    value.forEach((el, i) => {
      walkValue(el, `${path}[${i}]`, owner, { key: ctx.key, prev: value[i - 1] }, (v) => (value[i] = v), visit);
    });
  } else if (isPlainObject(value)) {
    for (const k of Object.keys(value)) {
      walkValue(value[k], `${path}.${k}`, owner, { key: k, prev: undefined }, (v) => (value[k] = v), visit);
    }
  }
}

/** The scanned surface: every value under `mcp.*`, `hooks[].command`, and every value under `x.*`. */
function walkManifest(m: ManifestV2, visit: Visit): void {
  for (const name of Object.keys(m.mcp)) {
    walkValue(m.mcp[name], `mcp.${name}`, `mcp:${name}`, { key: undefined, prev: undefined }, () => {}, visit);
  }
  // A manifest's own hooks belong to its own layer, named by the suit.
  const ids = hookOccurrenceIds(m.name, m.hooks);
  m.hooks.forEach((h, i) => {
    walkValue(h.command, `hooks[${i}].command`, `hook:${ids[i]}`, { key: "command", prev: undefined }, (v) => (h.command = v), visit);
  });
  for (const harness of HARNESSES) {
    const block = m.x[harness];
    if (block !== undefined) {
      walkValue(block, `x-${harness}`, `x:${harness}`, { key: undefined, prev: undefined }, () => {}, visit);
    }
  }
}

/** Every literal secret in the scanned surface, one entry per value, in walk order. */
export function findLiteralSecrets(m: ManifestV2): LiteralSecret[] {
  const found: LiteralSecret[] = [];
  walkManifest(m, (path, owner, value, ctx) => {
    const reason = classify(value, ctx);
    if (reason !== undefined) found.push({ path, owner, reason });
  });
  return found;
}

/** Deep copy keeping each object's prototype (null-prototype maps stay so). */
function deepClone<T>(v: T): T {
  if (Array.isArray(v)) return v.map(deepClone) as T;
  if (v !== null && typeof v === "object") {
    const out = Object.create(Object.getPrototypeOf(v)) as Record<string, unknown>;
    for (const k of Object.keys(v)) out[k] = deepClone((v as Record<string, unknown>)[k]);
    return out as T;
  }
  return v;
}

/** A copy of `m` with each found value replaced by `"<redacted>"`. `m` itself is not changed. */
export function redact(m: ManifestV2, found: LiteralSecret[]): ManifestV2 {
  const out = deepClone(m);
  const paths = new Set(found.map((f) => f.path));
  if (paths.size === 0) return out;
  walkManifest(out, (path, _owner, _value, _ctx, set) => {
    if (paths.has(path)) set("<redacted>");
  });
  return out;
}

const USE_REFS = "use ${ENV} or ${keychain:…}";

/**
 * Remote (and unknown) origins refuse every literal secret. A local origin gets
 * a warning per path and holds each owner inactive until it uses references.
 * Messages name paths only, never values.
 */
export function secretPolicy(
  origin: "local" | "remote" | "unknown",
  found: LiteralSecret[],
): { errors: string[]; warnings: string[]; inactive: { key: string; reason: string }[] } {
  const lines = found.map((f) => `literal secret in ${f.path} (${f.reason}); ${USE_REFS}`);
  if (origin !== "local") return { errors: lines, warnings: [], inactive: [] };
  const byOwner = new Map<string, string[]>();
  for (const f of found) {
    const list = byOwner.get(f.owner);
    if (list) list.push(f.path);
    else byOwner.set(f.owner, [f.path]);
  }
  const inactive = [...byOwner].map(([key, paths]) => ({
    key,
    reason: `literal secret in ${paths.join(", ")}; ${USE_REFS}`,
  }));
  return { errors: [], warnings: lines, inactive };
}

export interface SecretReader {
  env(n: string): string | undefined;
  keychain(s: string, a?: string): string | undefined;
}

/** Substitutes every reference. Throws MissingSecretError naming each missing ref (never a value). */
export function resolveSecretValue(value: string, reader: SecretReader): string {
  const missing: string[] = [];
  const out = splitRefs(value).map((p) => {
    if ("lit" in p) return p.lit;
    const v = p.ref.kind === "env" ? reader.env(p.ref.name) : reader.keychain(p.ref.service, p.ref.account);
    if (v === undefined) {
      missing.push(p.raw);
      return "";
    }
    return v;
  });
  if (missing.length > 0) throw new MissingSecretError(missing);
  return out.join("");
}
