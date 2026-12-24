import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  formerCopies,
  keepServer,
  listLibraryMcp,
  mcpLibraryDir,
  readLibraryMcp,
  sameServer,
  saveLibraryMcp,
} from "../../src/core/mcp-library.js";
import { parseMcpMap } from "../../src/core/manifest/mcp.js";
import { outsideDir, stdio, useTempHome } from "./helpers.js";

const home = useTempHome();

const parsed = (entry: unknown) => parseMcpMap({ s: entry }, "mem").s;
const file = (name: string) => path.join(mcpLibraryDir(), `${name}.yaml`);
const names = () => listLibraryMcp().map((e) => e.name);

describe("mcp library", () => {
  it("saves the first copy under its own name", () => {
    expect(mcpLibraryDir()).toBe(path.join(home(), "library", "mcp"));
    expect(readLibraryMcp("db")).toBeUndefined();
    expect(listLibraryMcp()).toEqual([]);
    const s = stdio("node", ["db.js"], { TOKEN: "${TOKEN}" });
    expect(keepServer("web", "db", s)).toBe("db");
    expect(sameServer(readLibraryMcp("db")!, s)).toBe(true);
    expect(listLibraryMcp()).toEqual([{ name: "db" }]);
  });

  it("round-trips a remote server", () => {
    const s = parsed({ type: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer ${T}" } });
    saveLibraryMcp("remote", s);
    expect(sameServer(readLibraryMcp("remote")!, s)).toBe(true);
  });

  it("equal settings make no second copy", () => {
    keepServer("web", "db", parsed({ command: "node", env: { A: "${A}", B: "${B}" } }));
    expect(keepServer("api", "db", parsed({ env: { B: "${B}", A: "${A}" }, command: "node", type: "stdio" }))).toBe("db");
    keepServer("web", "bare", parsed({ command: "node" }));
    expect(keepServer("api", "bare", parsed({ command: "node", args: [], env: {} }))).toBe("bare");
    expect(names()).toEqual(["bare", "db"]);
  });

  it("different settings are kept as db-from-web, then db-from-web-2", () => {
    keepServer("api", "db", stdio("one"));
    expect(keepServer("web", "db", stdio("two"))).toBe("db-from-web");
    expect(keepServer("web", "db", stdio("two"))).toBe("db-from-web");
    expect(keepServer("web", "db", stdio("three"))).toBe("db-from-web-2");
    expect(keepServer("web", "db", stdio("four"))).toBe("db-from-web-3");
    expect(keepServer("web", "db", stdio("three"))).toBe("db-from-web-2");
    expect(sameServer(readLibraryMcp("db")!, stdio("one"))).toBe(true);
    expect(sameServer(readLibraryMcp("db-from-web")!, stdio("two"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("files are 0600 and the dir 0700", () => {
    fs.mkdirSync(mcpLibraryDir(), { recursive: true });
    fs.chmodSync(mcpLibraryDir(), 0o755);
    saveLibraryMcp("db", stdio("node"));
    expect(fs.statSync(file("db")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(mcpLibraryDir()).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(mcpLibraryDir())).toEqual(["db.yaml"]);
  });

  it("refuses to overwrite a different server", () => {
    saveLibraryMcp("db", stdio("one"));
    saveLibraryMcp("db", stdio("one"));
    expect(() => saveLibraryMcp("db", stdio("two"))).toThrow(/different settings/);
    expect(sameServer(readLibraryMcp("db")!, stdio("one"))).toBe(true);
  });

  it("a broken file is listed with an error and never overwritten", () => {
    saveLibraryMcp("ok", stdio("node"));
    const bad = "command: [unclosed literal-value-123\n";
    fs.writeFileSync(file("db"), bad);
    fs.writeFileSync(file("odd"), "nonsense: 1\n");
    const list = listLibraryMcp();
    expect(list.map((e) => e.name)).toEqual(["db", "odd", "ok"]);
    expect(list[0].error).toMatch(/invalid YAML at line/);
    expect(list[0].error).not.toContain("literal-value-123");
    expect(list[1].error).toMatch(/unknown field/);
    expect(list[2].error).toBeUndefined();
    expect(() => readLibraryMcp("db")).toThrow(/invalid YAML/);
    expect(() => saveLibraryMcp("db", stdio("node"))).toThrow(/invalid YAML/);
    expect(keepServer("web", "db", stdio("node"))).toBe("db-from-web");
    expect(fs.readFileSync(file("db"), "utf8")).toBe(bad);
  });

  it.skipIf(process.platform === "win32")("refuses a link in place of the file", () => {
    const target = path.join(outsideDir(), "t.yaml");
    fs.writeFileSync(target, "command: node\n");
    fs.mkdirSync(mcpLibraryDir(), { recursive: true });
    fs.symlinkSync(target, file("db"));
    expect(() => readLibraryMcp("db")).toThrow(/link/);
    expect(() => saveLibraryMcp("db", stdio("node"))).toThrow(/link/);
    expect(() => keepServer("web", "db", stdio("other"))).toThrow(/link/);
    expect(listLibraryMcp()).toEqual([{ name: "db", error: expect.stringMatching(/link/) }]);
    expect(fs.readFileSync(target, "utf8")).toBe("command: node\n");
    expect(fs.existsSync(file("db-from-web"))).toBe(false);
  });

  it("refuses a suit copy name over 128 characters and writes nothing", () => {
    const name = "n".repeat(125);
    saveLibraryMcp(name, stdio("one"));
    expect(() => keepServer("web", name, stdio("two"))).toThrow(/at most 128/);
    expect(names()).toEqual([name]);
  });

  it("refuses a name that is not a name", () => {
    expect(() => saveLibraryMcp("../up", stdio("node"))).toThrow(/invalid name/);
    expect(() => readLibraryMcp("../up")).toThrow(/invalid name/);
  });

  it("a yaml warning does not print the source line", () => {
    fs.mkdirSync(mcpLibraryDir(), { recursive: true });
    fs.writeFileSync(file("db"), "command: !x FAKEVALUE123\n");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      expect(readLibraryMcp("db")).toBeDefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // A made-up token in each place a rejected file can hold one, a name included.
  const token = "sk-FAKEtoken0123456789abcdefABCDEF";
  it.each([
    ["an env value", `command: node\nenv: {T: "${token} \${bad name}"}\n`],
    ["an env name", `command: node\nenv: {"T=${token}": x}\n`],
    ["a header value", `type: http\nurl: https://example.test\nheaders: {Authorization: "Bearer ${token} \${bad name}"}\n`],
    ["a header name", `type: http\nurl: https://example.test\nheaders: {"Authorization: ${token}": x}\n`],
    ["a field name", `command: node\n"${token}": 1\n`],
    ["a type", `type: "${token}"\ncommand: node\n`],
    ["a non-string env value", `command: node\nenv: {T: ["${token}"]}\n`],
    ["an alias", `command: *${token}\n`],
  ])("a rejected file with a token as %s does not show it", (_, text) => {
    fs.mkdirSync(mcpLibraryDir(), { recursive: true });
    fs.writeFileSync(file("db"), text);
    const [entry] = listLibraryMcp();
    expect(entry.error).toBeDefined();
    expect(entry.error).not.toContain(token);
    let message = "";
    try {
      readLibraryMcp("db");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(token);
    expect(keepServer("web", "db", stdio("node"))).toBe("db-from-web");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable file is an error, not a different server", () => {
    saveLibraryMcp("db", stdio("node"));
    fs.chmodSync(file("db"), 0o000);
    try {
      expect(() => keepServer("web", "db", stdio("node"))).toThrow(/EACCES/);
      expect(fs.existsSync(file("db-from-web"))).toBe(false);
    } finally {
      fs.chmodSync(file("db"), 0o600);
    }
  });

  it("saves a server with an unset cwd a second time", () => {
    const s = { ...stdio("node"), cwd: undefined };
    saveLibraryMcp("db", s);
    saveLibraryMcp("db", s);
    expect(keepServer("web", "db", s)).toBe("db");
  });

  it("lists former copies by suit", () => {
    expect(formerCopies("db")).toEqual([]);
    keepServer("x", "db", stdio("base"));
    keepServer("web", "db", stdio("two"));
    keepServer("web", "db", stdio("three"));
    keepServer("api-2", "db", stdio("four"));
    keepServer("x", "other", stdio("base"));
    keepServer("web", "other", stdio("two"));
    fs.writeFileSync(file("db-from-broken"), "nonsense: 1\n");
    expect(formerCopies("db")).toEqual([
      { name: "db-from-api-2", suit: "api-2" },
      { name: "db-from-web", suit: "web" },
      { name: "db-from-web-2", suit: "web" },
    ]);
  });
});
