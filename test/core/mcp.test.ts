import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/core/hash.js";
import { parseMcpMap } from "../../src/core/manifest/mcp.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { stdio } from "./helpers.js";

describe("parseMcpMap", () => {
  it("accepts type: stdio with command (audit #23) and ws", () => {
    expect(parseMcpMap({ gh: { type: "stdio", command: "npx", args: ["x@1.0.0"] } }, "f").gh.transport).toBe("stdio");
    expect(parseMcpMap({ w: { type: "ws", url: "wss://h" } }, "f").w.transport).toBe("ws");
  });

  it("rejects mixed, incomplete and badly named entries", () => {
    expect(() => parseMcpMap({ a: { command: "x", url: "http://h" } }, "f")).toThrow(/both 'command'/);
    expect(() => parseMcpMap({ a: { type: "http" } }, "f")).toThrow(/'url' is required/);
    expect(() => parseMcpMap({ a: { type: "http", url: "http://h", gateway: true } }, "f")).toThrow(
      /gateway is only for stdio/,
    );
    expect(() => parseMcpMap({ "../x": { command: "x" } }, "f")).toThrow(/mcp/);
  });

  it("is wired into parseManifestV2", () =>
    expect(() => parseManifestV2({ version: 2, name: "s", mcp: { a: { type: "http" } } }, "f")).toThrow(/url/));

  it("normalizes stdio entries, filling defaults and omitting absent optionals", () => {
    const m = parseMcpMap({ gh: { command: "npx", args: ["-y", "x@1.0.0"] } }, "f");
    expect(m.gh).toEqual({ transport: "stdio", command: "npx", args: ["-y", "x@1.0.0"], env: {} });
    expect("cwd" in m.gh).toBe(false);
    expect("gateway" in m.gh).toBe(false);
    expect(() => canonicalJson(m)).not.toThrow();

    const full = parseMcpMap(
      { s: { command: "node", args: [], env: { TOKEN: "${GH_TOKEN}" }, cwd: "/srv", gateway: true } },
      "f",
    );
    expect(full.s).toEqual({
      transport: "stdio",
      command: "node",
      args: [],
      env: { TOKEN: "${GH_TOKEN}" },
      cwd: "/srv",
      gateway: true,
    });
    expect(stdio("npx", ["x@1.0.0"], { A: "1" })).toEqual({
      transport: "stdio",
      command: "npx",
      args: ["x@1.0.0"],
      env: { A: "1" },
    });
  });

  it("normalizes http, sse and ws entries with headers", () => {
    const m = parseMcpMap(
      {
        h: { type: "http", url: "https://h/mcp", headers: { Authorization: "Bearer ${keychain:gh}" } },
        s: { type: "sse", url: "http://h/sse" },
        w: { type: "ws", url: "ws://h" },
      },
      "f",
    );
    expect(m.h).toEqual({ transport: "http", url: "https://h/mcp", headers: { Authorization: "Bearer ${keychain:gh}" } });
    expect(m.s).toEqual({ transport: "sse", url: "http://h/sse", headers: {} });
    expect(m.w).toEqual({ transport: "ws", url: "ws://h", headers: {} });
  });

  it("builds every map with a null prototype and treats empty input as an empty map", () => {
    const m = parseMcpMap({ a: { command: "x", env: { K: "v" } }, b: { type: "http", url: "https://h" } }, "f");
    expect(Object.getPrototypeOf(m)).toBeNull();
    const a = m.a;
    const b = m.b;
    if (a.transport !== "stdio" || b.transport === "stdio") throw new Error("unexpected transports");
    expect(Object.getPrototypeOf(a.env)).toBeNull();
    expect(Object.getPrototypeOf(b.headers)).toBeNull();
    for (const empty of [undefined, null, {}]) {
      const e = parseMcpMap(empty, "f");
      expect(Object.keys(e)).toEqual([]);
      expect(Object.getPrototypeOf(e)).toBeNull();
    }
    // A key named __proto__ is a real entry, not a prototype change.
    const p = parseMcpMap(JSON.parse('{"x": {"command": "c", "env": {"__proto__": "v"}}}'), "f");
    const x = p.x;
    if (x.transport !== "stdio") throw new Error("unexpected transport");
    expect(Object.keys(x.env)).toEqual(["__proto__"]);
  });

  it("applies the shared name rules to server names", () => {
    expect(() => parseMcpMap({ "con.txt": { command: "x" } }, "f")).toThrow(/reserved Windows device/);
    expect(() => parseMcpMap({ "a.": { command: "x" } }, "f")).toThrow(/must not end with/);
    expect(() => parseMcpMap({ GH: { command: "x" }, gh: { command: "y" } }, "f")).toThrow(/duplicate name/);
  });

  it("rejects malformed maps and entries", () => {
    const bad: Array<[unknown, RegExp]> = [
      [[], /mcp must be a map/],
      ["x", /mcp must be a map/],
      [{ a: null }, /mcp\.a must be a mapping/],
      [{ a: {} }, /either 'command'.*or 'type' and 'url'/],
      [{ a: { command: "" } }, /'command' must be a non-empty string/],
      [{ a: { command: "x", args: "y" } }, /'args' must be a list of strings/],
      [{ a: { command: "x", args: [1] } }, /'args' must be a list of strings/],
      [{ a: { command: "x", env: [] } }, /'env' must be a mapping/],
      [{ a: { command: "x", env: { K: 1 } } }, /env\.K must be a string/],
      [{ a: { command: "x", env: { "1BAD": "v" } } }, /invalid env name '1BAD'/],
      [{ a: { command: "x", cwd: "" } }, /'cwd' must be a non-empty string/],
      [{ a: { command: "x", gateway: "yes" } }, /'gateway' must be true or false/],
      [{ a: { command: "x", headers: {} } }, /'headers' is only for http, sse and ws/],
      [{ a: { command: "x", bogus: 1 } }, /unknown field 'bogus'/],
      [{ a: { type: "stdio" } }, /'command' is required for type 'stdio'/],
      [{ a: { type: "stdio", command: "x", url: "http://h" } }, /both 'command'/],
      [{ a: { type: "http", url: "http://h", command: "x" } }, /both 'command'/],
      [{ a: { type: "grpc", url: "http://h" } }, /'type' must be one of stdio, http, sse, ws/],
      [{ a: { url: "http://h" } }, /'type' is required with 'url'/],
      [{ a: { type: "http", url: "" } }, /'url' must be a non-empty string/],
      [{ a: { type: "http", url: "ftp://h" } }, /http:\/\/ or https:\/\//],
      [{ a: { type: "ws", url: "https://h" } }, /ws:\/\/ or wss:\/\//],
      [{ a: { type: "http", url: "https://h", headers: { "Bad Name": "v" } } }, /invalid header name/],
      [{ a: { type: "http", url: "https://h", headers: { X: 1 } } }, /headers\.X must be a string/],
      [{ a: { type: "sse", url: "https://h", env: {} } }, /'env' is only for stdio/],
      [{ a: { type: "sse", url: "https://h", cwd: "/x" } }, /'cwd' is only for stdio/],
    ];
    for (const [doc, re] of bad) {
      expect(() => parseMcpMap(doc, "f"), JSON.stringify(doc)).toThrow(re);
    }
  });

  it("checks the syntax of every ${...} reference (stub until the secrets task)", () => {
    expect(() => parseMcpMap({ a: { command: "x", args: ["${OPEN"] } }, "f")).toThrow(/unterminated '\$\{'/);
    expect(() => parseMcpMap({ a: { command: "x", env: { K: "${}" } } }, "f")).toThrow(/empty '\$\{\}'/);
    expect(() => parseMcpMap({ a: { type: "http", url: "https://h/${", headers: {} } }, "f")).toThrow(
      /mcp\.a\.url/,
    );
    expect(() => parseMcpMap({ a: { type: "http", url: "https://h", headers: { H: "a${b" } } }, "f")).toThrow(
      /mcp\.a\.headers\.H/,
    );
    expect(parseMcpMap({ a: { command: "x", args: ["--t=${TOKEN}", "plain"] } }, "f").a.transport).toBe("stdio");
  });

  it("reports ManifestError with the server's field path", () => {
    try {
      parseMcpMap({ gh: { type: "http" } }, "suit.yaml");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ManifestError);
      expect((e as ManifestError).field).toBe("mcp.gh.url");
      expect((e as ManifestError).message).toContain("suit.yaml");
    }
  });
});

describe("parseManifestV2 mcp", () => {
  it("returns the parsed map on the manifest", () => {
    const m = parseManifestV2({ version: 2, name: "s", mcp: { gh: { command: "npx", args: ["x@1.0.0"] } } }, "f");
    expect(m.mcp.gh).toEqual(stdio("npx", ["x@1.0.0"]));
    expect(Object.getPrototypeOf(m.mcp)).toBeNull();
  });
});
