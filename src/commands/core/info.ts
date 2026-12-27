/**
 * `suit info <kind:name> [--json]`: one item's details.
 *
 * Reads never leave the item's own folder: its tree is walked with `walkTree`,
 * which refuses a link that does. A server shows the names of its env values
 * and headers, never a value; secrets in its command, arguments, folder and
 * address are redacted.
 */

import fs from "node:fs";
import { isIPv4 } from "node:net";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parse as parseYaml } from "yaml";
import { homeShown, userHome } from "../../core/home.js";
import { resolveLayers } from "../../core/layers.js";
import type { McpServerV2 } from "../../core/manifest/mcp.js";
import { findLiteralSecrets, redact } from "../../core/manifest/secrets.js";
import type { ManifestV2 } from "../../core/manifest/types.js";
import { readLibraryMcp, sameServer } from "../../core/mcp-library.js";
import { readNote } from "../../core/notes.js";
import { escapeText } from "../../core/review/plan.js";
import { redactTokens } from "../../core/stage.js";
import { listSuitNames, loadSuitDoc } from "../../core/suits.js";
import { walkTree } from "../../core/tree.js";
import { EditError, parseRef, type Ref, type RefKind } from "./edit.js";
import { err, EXIT, message, out } from "./format.js";
import { libraryEntries } from "./library-remove.js";

const MAX_FILES = 500;
const MAX_TEXT = 256 * 1024;

export interface InfoJson {
  state: "ok";
  kind: RefKind;
  name: string;
  /** "suits": a server only suits have. */
  where: "library" | "available" | "suits";
  description?: string;
  path?: string;
  files: { path: string; size: number }[];
  moreFiles: number;
  /** SKILL.md or the .md, without its frontmatter. */
  text?: { path: string; content: string; truncated: boolean };
  /** `from`: the parent the item is inherited from. */
  suits: { name: string; from?: string }[];
  notes: string;
  mcp?: {
    transport: string;
    command?: string;
    args?: string[];
    cwd?: string;
    url?: string;
    envNames: string[];
    headerNames: string[];
    /** Suits whose copy differs from the library's. */
    differsIn: string[];
  };
}

type Details = Pick<InfoJson, "where" | "description" | "path" | "files" | "moreFiles" | "text" | "mcp">;

interface Holder {
  name: string;
  from?: string;
  /** The manifest, when the suit names the item itself. */
  own?: ManifestV2;
}

/** The suits that have the item, themselves or through `extends`. */
function suitsWith({ kind, name }: Ref): Holder[] {
  const wanted = name.toLowerCase();
  const found: Holder[] = [];
  for (const suit of listSuitNames()) {
    try {
      const m = loadSuitDoc(suit).manifest;
      const names = kind === "mcp" ? Object.keys(m.mcp) : m[kind];
      if (names.some((n) => n.toLowerCase() === wanted)) {
        found.push({ name: suit, own: m });
      } else if (m.extends.length > 0) {
        const { origins } = resolveLayers(m.extends, (n) => ({ manifest: loadSuitDoc(n).manifest }));
        const key = Object.keys(origins).find((k) => k.toLowerCase() === `${kind}:${wanted}`);
        if (key !== undefined) found.push({ name: suit, from: origins[key] });
      }
    } catch {
      continue; // a suit that can't be loaded, or whose parents can't
    }
  }
  return found;
}

/** The first `MAX_TEXT` bytes of a text file; undefined for a binary one. */
function readText(file: string): { content: string; truncated: boolean; description?: string } | undefined {
  // A little extra, so a token cut at the limit is still recognised and redacted.
  const buffer = Buffer.alloc(MAX_TEXT + 4096);
  const fd = fs.openSync(file, "r");
  let read = 0;
  let size: number;
  try {
    size = fs.fstatSync(fd).size;
    for (let n = -1; n !== 0 && read < buffer.length; read += n) n = fs.readSync(fd, buffer, read, buffer.length - read, read);
  } finally {
    fs.closeSync(fd);
  }
  if (buffer.subarray(0, read).includes(0)) return undefined;
  // StringDecoder holds back a character cut in two.
  let content = new StringDecoder("utf8").write(buffer.subarray(0, read));
  let description: string | undefined;
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (front !== null) {
    content = content.slice(front[0].length);
    try {
      const d = (parseYaml(front[1], { logLevel: "error" }) as { description?: unknown } | null)?.description;
      if (typeof d === "string" && d !== "") description = redactTokens(d);
    } catch {
      // Unreadable frontmatter: no description.
    }
  }
  content = redactTokens(content);
  const truncated = size > MAX_TEXT;
  if (truncated) content = new StringDecoder("utf8").write(Buffer.from(content).subarray(0, MAX_TEXT));
  return { content, truncated, ...(description === undefined ? {} : { description }) };
}

/** An item's files and main text, from its folder or single file. */
function fileDetails({ kind, name }: Ref, at: string, where: "library" | "available"): Details {
  const root = fs.realpathSync(at);
  const single = fs.statSync(root).isFile();
  const entries = walkTree(root, { sizeOnly: true, ...(single ? { logicalName: `${name}.md` } : {}) });
  const files: { path: string; size: number }[] = [];
  for (const e of entries) {
    if (e.type === "file") files.push({ path: e.path, size: e.size! });
    else if (e.type === "symlink") {
      // A link the walk kept leads inside the folder.
      const st = fs.statSync(path.join(root, e.path));
      if (st.isFile()) files.push({ path: e.path, size: st.size });
    }
  }
  const atRoot = files.map((f) => f.path).filter((p) => !p.includes("/") && p.endsWith(".md"));
  const main = kind === "skills" ? atRoot.find((p) => p === "SKILL.md") : (atRoot.find((p) => p === `${name}.md`) ?? atRoot[0]);
  const read = main === undefined ? undefined : readText(single ? root : path.join(root, main));
  return {
    where,
    ...(read?.description === undefined ? {} : { description: read.description }),
    path: homeShown(at),
    files: files.slice(0, MAX_FILES).map((f) => ({ path: redactTokens(f.path), size: f.size })),
    moreFiles: Math.max(0, files.length - MAX_FILES),
    ...(read === undefined ? {} : { text: { path: redactTokens(main!), content: read.content, truncated: read.truncated } }),
  };
}

function itemDetails(ref: Ref): Details {
  const found = libraryEntries(ref);
  if (found.length > 1) throw new EditError(`${ref.kind}:${ref.name} exists as both '${ref.name}' and '${ref.name}.md'`);
  if (found.length === 1) return fileDetails(ref, found[0], "library");
  const own = path.join(userHome(), ".claude", "skills", ref.name);
  if (ref.kind === "skills" && fs.statSync(own, { throwIfNoEntry: false })?.isDirectory() === true) {
    return fileDetails(ref, own, "available");
  }
  throw new EditError(`there is no ${ref.kind}:${ref.name}`);
}

const HIDDEN = "<redacted>";
/** A plain `${VAR}` or `${keychain:…}` is a name, not a value. */
const REF = /^\$\{(?:keychain:[^}]+|[A-Za-z_]\w*)\}$/;
const hide = (v: string): string => (v === "" || REF.test(v) ? v : HIDDEN);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** A path segment that looks like a key rather than a word. */
function isOpaque(segment: string): boolean {
  if (UUID.test(segment)) return true;
  const s = segment.replace(/\$\{[^}]*\}/g, "");
  if (s.length < 16) return false;
  // Short words and numbers joined up (`server-filesystem-v2`) are a name.
  if (s.split(/[-_.]/).every((w) => /^([a-z]{1,12}|[A-Z]?[a-z]{1,11}|[0-9]{1,8}|v[0-9]+)$/.test(w))) return false;
  return /[0-9]/.test(s) || (/[a-z]/.test(s) && /[A-Z]/.test(s)) || s.length >= 32;
}

/** One whole address without its user, query values, fragment and key-like path parts. */
function scrubUrl(url: string): string {
  if (url === HIDDEN || REF.test(url)) return url;
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/i.exec(url);
  // An address that doesn't parse can't be taken apart safely (a `/` or `?` in a password).
  if (parts === null || !URL.canParse(url.replace(/\$\{[^}]*\}|<redacted>/g, "1"))) return HIDDEN;
  const [, scheme, authority, route, query, fragment] = parts;
  const at = authority.lastIndexOf("@");
  const host = at === -1 ? authority : `${hide(authority.slice(0, at))}${authority.slice(at)}`;
  const pathname = route
    .split("/")
    .map((s) => (isOpaque(s) ? HIDDEN : s))
    .join("/");
  const search = query
    ?.slice(1)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      return eq === -1 ? hide(pair) : pair.slice(0, eq + 1) + hide(pair.slice(eq + 1));
    })
    .join("&");
  return (
    scheme + host + pathname + (search === undefined ? "" : `?${search}`) + (fragment === undefined ? "" : `#${hide(fragment.slice(1))}`)
  );
}

/** `Name: value` with the value hidden. */
const headerLine = (s: string): string => s.replace(/^([^:]*:\s*)([\s\S]*)$/, (_, n: string, v: string) => n + hide(v));
/** `NAME=value` with the value hidden. */
const envLine = (s: string): string => s.replace(/^([^=]*=)([\s\S]*)$/, (_, n: string, v: string) => n + hide(v));

/*
 * A header or env flag inside a shell string, then its value: quoted, or bare.
 * As in a shell, escapes are read in pairs inside `"` (so `\"` doesn't end a
 * value) but a backslash is literal inside `'`. Whatever is glued after the
 * closing quote (`'a'\''b'`) is part of the value.
 */
const ESC = String.raw`\\[\s\S]`;
const DQUOTED = String.raw`"(?:${ESC}|[^"\\])*"?`;

/**
 * Groups: flag; `"` quote, name, value; `'` quote, name, value; closing quote,
 * glued on; bare name, value. Only one quote group matches, and the other's
 * backreference is empty, so `\2\5` is the quote that opened.
 * A `'` value ends at that same opener only: `'` at the next `'`, `\'` at the
 * next `\'` or the end of the string.
 */
function flagged(flag: string, name: string, bare: string): RegExp {
  return new RegExp(
    String.raw`((?:^|[\s;|&(])(?:${flag}))(?:` +
      String.raw`(?:(\\?")(${name})((?:(?!\2)(?:${ESC}|[^\\]))*)|(\\?')(${name})((?:(?!\5)[\s\S])*?))` +
      String.raw`(\2\5|\\?$)((?:${ESC}|${DQUOTED}|'[^']*'?|[^\s"';|&\\])*)` +
      String.raw`|(${name})((?:${ESC}|${DQUOTED}|'[^']*'?|${bare})*))`,
    "g",
  );
}

/*
 * Short flags ending in `H` (`-H`, `-sH`, `-4sH`, `-#H`). A token starting
 * `-e` is an env flag, whatever its variable's name holds (`-eOAUTH`).
 */
const H_CLUSTER = String.raw`-(?!e)[A-Za-z0-9#]*?H`;
/** A flag quoted as its own word (`'-H' 'X: v'`), up to its value. */
const ownWord = (flag: string): string => String.raw`\\?["'](?:${flag})\\?["'](?:=|\s+)`;
const HEADER_FLAGS = String.raw`${ownWord(`${H_CLUSTER}|--header`)}|${H_CLUSTER}=?\s*|--header(?:=|\s+)`;
const HEADER_NAME = String.raw`[^:="'\s]+:\s*`;
const ENV_FLAGS = String.raw`${ownWord("-e|--env")}|-e=?\s*|--env(?:=|\s+)`;
const ENV_NAME = String.raw`[A-Za-z_]\w*=`;
const HEADER_IN_TEXT = flagged(HEADER_FLAGS, HEADER_NAME, String.raw`(?!\s-|[;|&])[^"'\\]`);
const ENV_IN_TEXT = flagged(ENV_FLAGS, ENV_NAME, String.raw`[^\s"';|&\\]`);
/** A flag quoted together with its value (`'-eNAME=v'`); unquoted ones are left as they are. */
const QUOTED_HEADER = flagged("", `(?:${HEADER_FLAGS})${HEADER_NAME}`, "(?!)");
const QUOTED_ENV = flagged("", `(?:${ENV_FLAGS})${ENV_NAME}`, "(?!)");

function hideFlagged(_: string, ...groups: (string | undefined)[]): string {
  const [flag, dQuote, dName, dValue, sQuote, sName, sValue, end, glued, name, value] = groups;
  const quote = dQuote ?? sQuote;
  if (quote === undefined) return flag! + name! + hide(value!);
  return flag! + quote + (dName ?? sName)! + (glued ? HIDDEN : hide((dValue ?? sValue)!)) + end!;
}

/*
 * Flags whose value is a credential: a bearer token, the password of `-p`
 * (a plain number is a port and stays) and of `-u user:password`. Short flags
 * take the value attached too (`-pX`, `-suuser:X`).
 */
type Credential = "token" | "password" | "user";
const CREDENTIAL_FLAGS: { kind: Credential; short?: string; long?: string }[] = [
  { kind: "token", long: "--(?:[oO]auth2-?)?[bB]earer" },
  { kind: "password", short: "-p" },
  { kind: "user", short: String.raw`-(?!e)[A-Za-z0-9#]*?[uU]`, long: "--(?:proxy-)?user" },
];

/** `v`, which may be in quotes, with its secret part hidden. */
function cut(kind: Credential, v: string): string {
  const [, open = "", inner, close = ""] = /^(\\?["'])([\s\S]*?)(\1)?$/.exec(v) ?? [undefined, "", v, ""];
  if (REF.test(inner) || (kind === "password" && /^\d+$/.test(inner))) return v;
  if (kind !== "user") return open + hide(inner) + close;
  const colon = inner.indexOf(":");
  // No password without a colon; an address is taken apart on its own.
  if (colon === -1 || /^[a-z][a-z0-9+.-]*:\/\//i.test(inner)) return v;
  const [name, password] = [inner.slice(0, colon), inner.slice(colon + 1)];
  // Some services take a key as the user name, with a stand-in password or none.
  const user = isOpaque(name) || password === "x-oauth-basic" ? hide(name) : name;
  return `${open}${user}:${hide(password)}${close}`;
}

/*
 * One shell word, as `flagged` reads one: a value opened by `\"` or `\'` runs
 * to the next such quote, escapes are read in pairs, and whatever is glued on
 * belongs to it.
 */
/** Between words: space, or a line continuation. */
const GAP = String.raw`(?:\s|\\\r?\n)`;
const PIECE = String.raw`\\"(?:(?!\\")[\s\S])*(?:\\"|$)|\\'(?:(?!\\')[\s\S])*(?:\\'|$)|${ESC}|${DQUOTED}|'[^']*'?|[^\s"';|&\\<>]`;

const either = (short: string | undefined, long: string | undefined): string => [long, short].filter(Boolean).join("|");

const CREDENTIAL_RULES = CREDENTIAL_FLAGS.map(({ kind, short, long }) => {
  const attached = either(short === undefined ? undefined : `${short}=?`, long === undefined ? undefined : `${long}=`);
  // After `=` too, a line may go on.
  const equals = String.raw`=(?:\\\r?\n[ \t]*)*`;
  const spaced = either(short === undefined ? undefined : `${short}(?:${equals}|${GAP}*)`, long === undefined ? undefined : `${long}(?:${equals}|${GAP}+)`);
  // A quoted flag is followed by a space; nothing is attached to it.
  const quoted = String.raw`\\?["'](?:${either(short, long)})\\?["'](?:${equals}|${GAP}+)`;
  // A `-p` followed by another flag has no value of its own.
  const not = kind === "password" ? "(?!-)" : "";
  return {
    kind,
    alone: new RegExp(`^(?:${either(short, long)})$`),
    attached: new RegExp(String.raw`^(${attached})([\s\S]+)$`),
    // Groups: lead; `"` quote, flag, rest; `'` quote, flag, rest; glued on.
    wholeQuoted: new RegExp(
      String.raw`(^|[\s;|&(])(?:(\\?")(${attached})((?:(?!\2)(?:${ESC}|[^\\]))+)\2|(\\?')(${attached})((?:(?!\5)[\s\S])+)\5)((?:${PIECE})*)`,
      "g",
    ),
    inText: new RegExp(
      String.raw`((?:^|[\s;|&(])(?:${quoted}|${spaced}))${not}(?!\\\r?\n)((?:${PIECE})+)`,
      "g",
    ),
  };
});

/*
 * A credential named by its header or scheme, wherever it is written. Where an
 * `Authorization` value ends depends on how it is quoted, nested and escaped,
 * so everything after the name goes; only a common scheme is left to read.
 */
const AUTHORIZATION = /Authorization\\?["']?\s*[:=]\s*\\?["']?(?:(?:Bearer|Basic|Token)[ \t]+)?/gi;
/** Nothing left to hide: already redacted, or a reference, and then only what closes it. */
const DONE = /^(?:(?:[\w-]+[ \t]+)?<redacted>|\$\{(?:keychain:[^}]+|[A-Za-z_]\w*)\})?["'\\}\]]*$/;

const NAMES_CREDENTIAL = String.raw`[\w-]*(?:authorization|key|token|secret|cookie)[\w-]*:?`;
/** A header's name and value as two words after its flag (`--headers Authorization X`). */
const HEADER_PAIR = new RegExp(
  String.raw`((?:^|[\s;|&(])(?:-H|--headers?)${GAP}+["']?(?:${NAMES_CREDENTIAL})["']?${GAP}+(?:(?:bearer|basic|token)${GAP}+)?)(?!\\\r?\n)((?:${PIECE})+)`,
  "gi",
);

/** An argument after which the next one is a credential: `Authorization:`, or one ending in its scheme. */
const OWES = /^(?:[^\s=:]+=)?(?:proxy-)?authorization:(?:\s*(?:bearer|basic|token))?$/i;
/** A header name given alone after its flag: its value is the next argument. */
const CREDENTIAL_NAME = new RegExp(`^${NAMES_CREDENTIAL}$`, "i");
const SCHEME_WORD = /^(?:bearer|basic|token)$/i;

/** The arguments that hold a value named by an earlier one, by index. */
function owedValues(args: string[]): Set<number> {
  const found = new Set<number>();
  let owed = false;
  args.forEach((a, i) => {
    const before = args[i - 1] ?? "";
    if (owed && !SCHEME_WORD.test(a)) {
      found.add(i);
      owed = false;
    } else if (OWES.test(a) || (CREDENTIAL_NAME.test(a) && (HEADER_FLAG.test(before) || before === "--headers"))) owed = true;
  });
  return found;
}

/** A value an earlier argument named, its scheme left to read. */
const owedValue = (a: string): string => a.replace(/^((?:bearer|basic|token)\s+)?([\s\S]*)$/i, (_, scheme: string | undefined, v: string) => (scheme ?? "") + hide(v));

/** A header value as one shell word: its quotes and a scheme are left to read. */
function owedWord(v: string): string {
  const [, open = "", inner, close = ""] = /^(\\?["'])([\s\S]*?)(\1)?$/.exec(v) ?? [undefined, "", v, ""];
  return SCHEME_WORD.test(v) ? v : open + owedValue(inner) + close;
}

function hideAuthorization(s: string): string {
  for (const m of s.matchAll(AUTHORIZATION)) {
    const end = m.index + m[0].length;
    if (!DONE.test(s.slice(end))) return s.slice(0, end) + HIDDEN;
  }
  return s;
}
const BEARER = /(\bBearer[ \t]+)(?!-)((?:\$\{[^}]*\}|[^\s"'\\;|&<>,{}])+)/gi;

function hideCredentials(s: string): string {
  const flags = CREDENTIAL_RULES.reduce(
    (text, r) =>
      text
        .replace(r.wholeQuoted, (found: string, ...g: (string | undefined)[]) => {
          const [lead, dq, dflag, drest, sq, sflag, srest, glued] = g;
          const q = (dq ?? sq)!;
          const value = glued ? `${drest ?? srest}${q}${glued}` : (drest ?? srest)!;
          const hidden = cut(r.kind, value);
          return hidden === value ? found : lead! + q + (dflag ?? sflag)! + hidden + q;
        })
        .replace(r.inText, (_, flag: string, v: string) => flag + cut(r.kind, v)),
    s,
  );
  const scheme = (_: string, before: string, v: string): string => before + hide(v);
  // The whole header first: a token hidden on its own would pass for a value already done.
  return hideAuthorization(flags.replace(HEADER_PAIR, (_, before: string, v: string) => before + owedWord(v))).replace(BEARER, scheme);
}

/** Free text (a command, or a shell string): flagged values and every address in it. */
function scrubText(s: string): string {
  const whole = /^((?:--?[\w-]+=)?)([a-z][a-z0-9+.-]*:\/\/\S*)$/i.exec(s);
  if (whole !== null) return whole[1] + scrubUrl(whole[2]);
  return hideCredentials(s
    .replace(QUOTED_HEADER, hideFlagged)
    .replace(QUOTED_ENV, hideFlagged)
    .replace(HEADER_IN_TEXT, hideFlagged)
    .replace(ENV_IN_TEXT, hideFlagged))
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/(?:<redacted>|[^\s<>])+/gi, (found) => {
      // Closing quotes and punctuation belong to the text around the address.
      const tail = /["'`)\];,\\]*$/.exec(found)![0];
      return scrubUrl(found.slice(0, found.length - tail.length)) + tail;
    });
}

const HEADER_FLAG = new RegExp(`^(?:${H_CLUSTER}|--header)$`);
const HEADER_ATTACHED = new RegExp(String.raw`^(${H_CLUSTER}=?|--header=)([^-\s=][\s\S]*)$`);
/** `Name: value`; a `=` before the `:` means it is not one. */
const HEADER_SHAPE = /^[^:=]*:/;

const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@(?:latest|\d+\.\d+\.\d+))?$/;

function portMapping(value: string): boolean {
  const m = /^(?:([\d.]+):)?(\d{1,5}):(\d{1,5})(?:\/(?:tcp|udp|sctp))?$/.exec(value);
  return m !== null && (m[1] === undefined || isIPv4(m[1])) && Number(m[2]) <= 65535 && Number(m[3]) <= 65535;
}

/**
 * Count only unambiguous leading options. At an unknown option, an image or
 * a program name, stop: later -p and -u may belong to another command.
 */
function readablePrefix(command: string, args: string[]): number {
  const docker = command === "docker" && args[0] === "run";
  if (!docker && command !== "npx") return 0;
  const noValue = docker ? /^(?:--rm|-[itd]+)$/ : /^(?:-y|--yes)$/;
  let i = docker ? 1 : 0;
  while (i < args.length) {
    const flag = args[i];
    const value = args[i + 1] ?? "";
    if (noValue.test(flag)) i++;
    else if (command === "npx" && flag === "-p" && NPM_PACKAGE.test(value) && !isOpaque(value)) i += 2;
    else if (docker && flag === "-p" && portMapping(value)) i += 2;
    else if (docker && flag === "-u" && /^\d{1,10}:\d{1,10}$/.test(value)) i += 2;
    else break;
  }
  return i;
}

/** Leave quoting, shell operators and the rest of the line to the usual scrubber. */
function scrubCommand(line: string): string {
  if (!/^(?:npx|docker)[ \t]/.test(line)) return scrubText(line);
  const words = [...line.matchAll(/[^ \t]+/g)];
  const [command, ...args] = words.map((w) => w[0]);
  const last = words[readablePrefix(command, args)];
  const end = last.index + last[0].length;
  return line.slice(0, end) + scrubText(line.slice(end));
}

/** Header and env values given as arguments, which the literal-secret check does not all know. */
function scrubArgs(command: string, args: string[]): string[] {
  const prefix = readablePrefix(command, args);
  const owed = owedValues(args);
  return args.map((a, i) => {
    if (owed.has(i)) return owedValue(a);
    if (i < prefix) return a;
    const before = args[i - 1] ?? "";
    if (HEADER_FLAG.test(before) && HEADER_SHAPE.test(a)) return headerLine(a);
    if ((before === "-e" || before === "--env") && /^[^=\s]+=/.test(a)) return envLine(a);
    // The value attached to its flag: the rest of the argument is the value.
    const env = /^(-e=?|--env=)([A-Za-z_]\w*=[\s\S]*)$/.exec(a);
    if (env !== null) return env[1] + envLine(env[2]);
    const header = HEADER_ATTACHED.exec(a);
    if (header !== null && HEADER_SHAPE.test(header[2])) return header[1] + headerLine(header[2]);
    for (const r of CREDENTIAL_RULES) {
      if (r.alone.test(before) && !(r.kind === "password" && a.startsWith("-"))) {
        const value = cut(r.kind, a);
        if (value !== a) return value;
      }
      const joined = r.attached.exec(a);
      if (joined !== null) {
        const value = cut(r.kind, joined[2]);
        if (value !== joined[2]) return joined[1] + value;
      }
    }
    if (i === 1 && before === "-c" && /^(?:sh|bash|zsh)$/.test(command)) return scrubCommand(a);
    return scrubText(a);
  });
}

/** Shorter env and header values (`1`, `true`) are too common to blank wherever they occur. */
const MIN_VALUE = 6;

/** `v` as it would be written in an address; nothing for a lone surrogate, which can't be. */
function encoded(v: string): string[] {
  try {
    return [encodeURIComponent(v)];
  } catch {
    return [];
  }
}

/** Replaces every run of `MIN_VALUE` or more characters of `text` that `value` also has. */
function blankPieces(text: string, value: string): string {
  let result = "";
  for (let i = 0; i < text.length; ) {
    let j = i;
    while (j < text.length && value.includes(text.slice(i, j + 1))) j++;
    if (j - i >= MIN_VALUE) {
      result += HIDDEN;
      i = j;
    } else result += text[i++];
  }
  return result;
}

/**
 * Replaces the server's own literal env and header values, wherever else they
 * were written. It takes the text before and after the other redaction: it
 * works on the result, so an address is taken apart while it is still whole,
 * and when that hid only a part of a value, the parts left over go too.
 */
function withoutValues(server: McpServerV2): (before: string, after: string) => string {
  const own = Object.values(server.transport === "stdio" ? server.env : server.headers);
  const values = own
    .flatMap((v) => [v, v.replace(/^(Bearer|Basic|Token)\s+/i, "")])
    .filter((v) => v.length >= MIN_VALUE && !REF.test(v))
    .flatMap((v) => [v, ...encoded(v)])
    .sort((a, b) => b.length - a.length);
  const count = (s: string, v: string): number => s.split(v).length - 1;
  return (before, after) =>
    values.reduce((text, v) => {
      const replaced = text.replaceAll(v, HIDDEN);
      return count(before, v) > count(after, v) ? blankPieces(replaced, v) : replaced;
    }, after);
}

/** What may be shown of a server: the names of its values, and the rest redacted. */
function shown(name: string, server: McpServerV2): Omit<NonNullable<InfoJson["mcp"]>, "differsIn"> {
  const manifest: ManifestV2 = {
    version: 2,
    name: "info",
    tags: [],
    extends: [],
    skills: [],
    commands: [],
    agents: [],
    rules: [],
    mcp: { [name]: server },
    hooks: [],
    permissions: {},
    x: {},
  };
  const safe = redact(manifest, findLiteralSecrets(manifest)).mcp[name];
  const clean = withoutValues(server);
  if (safe.transport !== "stdio") {
    const url = clean(safe.url, redactTokens(scrubUrl(safe.url)));
    return { transport: safe.transport, url, envNames: [], headerNames: Object.keys(safe.headers).map(redactTokens) };
  }
  const args = scrubArgs(safe.command, safe.args).map(redactTokens);
  const { cwd } = safe;
  return {
    transport: safe.transport,
    command: clean(safe.command, redactTokens(scrubCommand(safe.command))),
    args: args.map((a, i) => clean(safe.args[i], a)),
    ...(cwd === undefined ? {} : { cwd: clean(cwd, redactTokens(path.isAbsolute(cwd) ? homeShown(cwd) : cwd)) }),
    envNames: Object.keys(safe.env).map(redactTokens),
    headerNames: [],
  };
}

/** The library's server, else the first defining suit's. */
function serverDetails(name: string, holders: Holder[]): Details {
  const library = readLibraryMcp(name);
  const copies = holders.flatMap((h) => {
    const key = Object.keys(h.own?.mcp ?? {}).find((n) => n.toLowerCase() === name.toLowerCase());
    return key === undefined ? [] : [{ suit: h.name, server: h.own!.mcp[key] }];
  });
  const server = library ?? copies[0]?.server;
  if (server === undefined) throw new EditError(`there is no mcp:${name}`);
  return {
    where: library === undefined ? "suits" : "library",
    ...(library === undefined ? {} : { path: homeShown(libraryEntries({ kind: "mcp", name })[0]) }),
    files: [],
    moreFiles: 0,
    mcp: {
      ...shown(name, server),
      differsIn: library === undefined ? [] : copies.filter((c) => !sameServer(c.server, library)).map((c) => c.suit),
    },
  };
}

export function buildInfo(ref: Ref): InfoJson {
  const holders = suitsWith(ref);
  const details = ref.kind === "mcp" ? serverDetails(ref.name, holders) : itemDetails(ref);
  return {
    state: "ok",
    kind: ref.kind,
    name: ref.name,
    ...details,
    suits: holders.map((h) => ({ name: h.name, ...(h.from === undefined ? {} : { from: h.from }) })),
    notes: readNote(ref.kind, ref.name),
  };
}

function print(i: InfoJson): void {
  const line = (label: string, value: string): void => out(`${label}: ${escapeText(value)}`);
  const block = (title: string, body: string): void => {
    out(`${escapeText(title)}:`);
    for (const l of body.replace(/\n$/, "").split("\n")) out(`  ${escapeText(l)}`);
  };
  out(`${escapeText(`${i.kind}:${i.name}`)} (${i.where === "suits" ? "only in suits" : i.where})`);
  if (i.description !== undefined) line("description", i.description);
  if (i.path !== undefined) line("path", i.path);
  line("suits", i.suits.map((s) => (s.from === undefined ? s.name : `${s.name} (from ${s.from})`)).join(", ") || "-");
  const m = i.mcp;
  if (m !== undefined) {
    line("transport", m.transport);
    if (m.command !== undefined) line("command", [m.command, ...(m.args ?? [])].join(" "));
    if (m.cwd !== undefined) line("cwd", m.cwd);
    if (m.url !== undefined) line("url", m.url);
    if (m.envNames.length > 0) line("env", m.envNames.join(", "));
    if (m.headerNames.length > 0) line("headers", m.headerNames.join(", "));
    if (m.differsIn.length > 0) line("differs in", m.differsIn.join(", "));
  }
  if (i.files.length > 0) {
    out("files:");
    for (const f of i.files) out(`  ${escapeText(f.path)}  ${f.size}`);
    if (i.moreFiles > 0) out(`  and ${i.moreFiles} more`);
  }
  if (i.notes !== "") block("notes", i.notes);
  if (i.text !== undefined) block(`${i.text.path}${i.text.truncated ? " (truncated)" : ""}`, i.text.content);
}

export async function cmdInfo(refArg: string, o: { json?: boolean }): Promise<number> {
  try {
    const info = buildInfo(parseRef(refArg, "suit info"));
    if (o.json === true) out(JSON.stringify(info));
    else print(info);
    return EXIT.ok;
  } catch (e) {
    // A walk or file error quotes entry names and link targets.
    const text = redactTokens(message(e));
    if (o.json === true) out(JSON.stringify({ state: "error", message: text }));
    else err(escapeText(text));
    return EXIT.error;
  }
}
