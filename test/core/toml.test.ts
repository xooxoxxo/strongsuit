import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { readToml, tomlString, TomlSyntaxError, writeToml } from "../../src/core/toml.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-toml-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("writeToml and readToml", () => {
  it("round-trips a nested table through a file", () => {
    const obj = {
      model: "gpt-5",
      projects: { "/Users/me/app": { trust_level: "trusted" } },
      mcp_servers: { docs: { command: "npx", args: ["-y", "docs-mcp"], enabled: true } },
    };
    const file = path.join(dir, "config.toml");
    fs.writeFileSync(file, writeToml(obj));
    expect(readToml(file)).toEqual(obj);
  });

  it("produces byte-identical output regardless of key insertion order", () => {
    const a = { zeta: 1, alpha: { second: true, first: "x" }, mid: [1, 2] };
    const b = { mid: [1, 2], alpha: { first: "x", second: true }, zeta: 1 };
    expect(writeToml(a)).toBe(writeToml(b));
  });

  it("sorts keys at every depth but keeps array order", () => {
    const out = writeToml({ b: { y: 1, x: 2 }, a: [{ d: 1, c: 2 }] });
    expect(out.indexOf("x = 2")).toBeLessThan(out.indexOf("y = 1"));
    expect(out).toContain("c = 2\nd = 1");
  });

  it("writes output that the parser reads back unchanged", () => {
    const obj = { s: 'quote " and back \\ slash', n: "line\nbreak", u: "café ☕" };
    expect(parse(writeToml(obj))).toEqual(obj);
  });

  it("reports the file and line of a syntax error", () => {
    const file = path.join(dir, "bad.toml");
    fs.writeFileSync(file, 'ok = 1\nthis is = = broken\nlater = 2\n');
    let caught: unknown;
    try {
      readToml(file);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TomlSyntaxError);
    const err = caught as TomlSyntaxError;
    expect(err.file).toBe(file);
    expect(err.line).toBe(2);
    expect(err.message).toContain(file);
    expect(err.message).toContain(":2");
  });

  it("reports line 1 for an error on the first line", () => {
    const file = path.join(dir, "first.toml");
    fs.writeFileSync(file, "= nope\n");
    expect(() => readToml(file)).toThrow(TomlSyntaxError);
    try {
      readToml(file);
    } catch (err) {
      expect((err as TomlSyntaxError).line).toBe(1);
    }
  });
});

describe("tomlString", () => {
  const samples = [
    "plain",
    'has "double" quotes',
    "back\\slash",
    "line one\nline two",
    "carriage\rreturn",
    "tab\there",
    "control\u0001char",
    "del\u007fchar",
    "café ☕ 日本語",
    "",
    "trailing backslash\\",
    'mixed "\\\n\t end',
  ];

  for (const sample of samples) {
    it(`round-trips ${JSON.stringify(sample)} through a TOML value`, () => {
      const quoted = tomlString(sample);
      expect(parse(`v = ${quoted}`)).toEqual({ v: sample });
    });
  }

  it("returns a basic string in double quotes", () => {
    expect(tomlString("x")).toBe('"x"');
  });

  it("escapes quotes, backslashes and newlines", () => {
    expect(tomlString('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
  });

  it("keeps non-ASCII characters as written", () => {
    expect(tomlString("é")).toBe('"é"');
  });
});
