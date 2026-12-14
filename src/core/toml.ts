import fs from "node:fs";
import { parse, stringify, TomlError } from "smol-toml";

/** A TOML document read from disk: a table of values. */
export type TomlTable = Record<string, unknown>;

/** A TOML file that does not parse. `line` and `column` are 1-based. */
export class TomlSyntaxError extends Error {
  readonly file: string;
  readonly line: number;
  readonly column: number;

  constructor(file: string, line: number, column: number, reason: string) {
    super(`${file}:${line}:${column}: invalid TOML: ${reason}`);
    this.name = "TomlSyntaxError";
    this.file = file;
    this.line = line;
    this.column = column;
  }
}

/** Parse a TOML file. A syntax error throws `TomlSyntaxError` with the file and line. */
export function readToml(file: string): TomlTable {
  const text = fs.readFileSync(file, "utf8");
  try {
    return parse(text) as TomlTable;
  } catch (err) {
    if (err instanceof TomlError) {
      const reason = err.message.split("\n")[0]!.replace(/^Invalid TOML document: /, "");
      throw new TomlSyntaxError(file, err.line, err.column, reason);
    }
    throw err;
  }
}

/** Serialise a table to TOML with keys sorted at every depth, so the output is byte-stable. */
export function writeToml(obj: TomlTable): string {
  return stringify(sortKeys(obj) as Parameters<typeof stringify>[0]);
}

/**
 * Quote a string as a TOML basic string, for a `-c key=value` override.
 * Escapes quotes, backslashes and control characters; other characters pass through.
 */
export function tomlString(s: string): string {
  const escaped = s.replace(/[\\"\u0000-\u001f\u007f]/g, (ch) => {
    switch (ch) {
      case "\\":
        return "\\\\";
      case '"':
        return '\\"';
      case "\b":
        return "\\b";
      case "\t":
        return "\\t";
      case "\n":
        return "\\n";
      case "\f":
        return "\\f";
      case "\r":
        return "\\r";
      default:
        return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
    }
  });
  return `"${escaped}"`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v) || v instanceof Date) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = sortKeys(value[key]);
  }
  return out;
}
