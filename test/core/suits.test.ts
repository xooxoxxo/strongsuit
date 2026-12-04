import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { suitsDir } from "../../src/core/home.js";
import { parseModel } from "../../src/core/manifest/model.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { serializeManifestV2 } from "../../src/core/manifest/serialize.js";
import { convertV1ToV2 } from "../../src/core/manifest/v1.js";
import { listSuitNames, loadSuitDoc, saveSuitV2, suitFile } from "../../src/core/suits.js";
import { useTempHome, v2, writeSuit } from "./helpers.js";

describe("suit store", () => {
  const home = useTempHome();

  it("round-trips every field through YAML", () => {
    expect(home()).toBe(process.env.STRONGSUIT_HOME);
    const full = parseManifestV2({ version: 2, name: "full", description: "d", tags: ["git"], extends: ["base"], inherit: "ambient",
      skills: ["s"], rules: ["r"], mcp: { a: { type: "stdio", command: "node", args: ["x"], env: { T: "${T}" } }, b: { type: "http", url: "https://h", headers: {} } },
      hooks: [{ event: "stop", command: "x", optional: true }], model: { claude: "claude-opus-5-5" },
      permissions: { network: "deny", tool_deny: ["Bash"] }, "x-claude": { plugins: ["p@m"] } }, "f");
    saveSuitV2(full);
    expect(loadSuitDoc("full").manifest).toEqual(full);
    expect(fs.readFileSync(suitFile("full"), "utf8")).toMatch(/x-claude:/);
    for (const model of ["fast", "gpt-6"]) {
      const m = { ...full, model: parseModel(model, "f") };
      saveSuitV2(m);
      expect(loadSuitDoc("full").manifest.model).toEqual(m.model);
    }
  });

  it("loads v1 read-only, keeping Claude-only data", () => {
    writeSuit("old", "name: old\ncomponents:\n  skills: [a]\n  mcp:\n    - {name: gh, type: stdio, command: npx}\n  hooks:\n    - {event: PreToolUse, command: x}\n");
    const d = loadSuitDoc("old");
    expect(d).toMatchObject({ version: 1, readOnly: true });
    expect(d.manifest.x.claude?.hooks).toEqual({ PreToolUse: [{ hooks: [{ type: "command", command: "x" }] }] });
    expect(d.warnings).toContain("hooks is Claude-only in v1; moved to x-claude");
  });

  it("errors on duplicate v1 MCP names", () => {
    writeSuit("dup", "name: dup\ncomponents:\n  mcp:\n    - {name: a, command: x}\n    - {name: a, command: y}\n");
    expect(() => loadSuitDoc("dup")).toThrow(/duplicate MCP server 'a'/);
  });

  it("never overwrites v1 or an unparseable manifest", () => {
    const f1 = writeSuit("old", "name: old\n"), f2 = writeSuit("bad", "version: 2\nname: [bad\n");
    expect(() => saveSuitV2(v2("old"))).toThrow(/v1 manifests are read-only/);
    expect(() => loadSuitDoc("bad")).toThrow(/line \d+/);
    expect(() => saveSuitV2(v2("bad"))).toThrow(/fails to parse/);
    expect([fs.readFileSync(f1, "utf8"), fs.readFileSync(f2, "utf8")]).toEqual(["name: old\n", "version: 2\nname: [bad\n"]);
  });

  it("checks the dir name and lists suit dirs only", () => {
    writeSuit("dir", "version: 2\nname: other\n");
    expect(() => loadSuitDoc("dir")).toThrow(/must match its directory/);
    fs.mkdirSync(path.join(suitsDir(), ".tmp"), { recursive: true });
    expect(listSuitNames()).toEqual(["dir"]);
  });

  it("hashes the file bytes and leaves no temp file behind", () => {
    saveSuitV2(v2("h", { skills: ["a"] }));
    const d = loadSuitDoc("h");
    expect(d).toMatchObject({ version: 2, readOnly: false, warnings: [] });
    expect(d.rawHash).toBe(sha256Hex(fs.readFileSync(suitFile("h"))));
    expect(fs.readdirSync(path.dirname(suitFile("h")))).toEqual(["suit.yaml"]);
  });

  it("refuses a manifest whose name is not a valid suit name", () => {
    expect(() => suitFile("../escape")).toThrow(/invalid name/);
    expect(() => saveSuitV2(v2("ok", { name: "../escape" }))).toThrow(/invalid name/);
    expect(fs.existsSync(suitsDir())).toBe(false);
  });

  it.skipIf(process.platform === "win32")("never replaces a symlinked suit.yaml", () => {
    const target = path.join(home(), "dotfiles", "suit.yaml");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "version: 2\nname: ln\n");
    fs.mkdirSync(path.join(suitsDir(), "ln"), { recursive: true });
    fs.symlinkSync(target, suitFile("ln"));
    expect(loadSuitDoc("ln").manifest.name).toBe("ln");
    expect(() => saveSuitV2(v2("ln", { skills: ["a"] }))).toThrow(/suit\.yaml is a symlink; edit its target/);
    expect(fs.lstatSync(suitFile("ln")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("version: 2\nname: ln\n");
    expect(fs.readdirSync(path.join(suitsDir(), "ln"))).toEqual(["suit.yaml"]);
    expect(fs.readdirSync(path.dirname(target))).toEqual(["suit.yaml"]);
  });

  it.skipIf(process.platform === "win32")("never writes into a symlinked suit directory", () => {
    const real = path.join(home(), "dotfiles", "ld");
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, "suit.yaml"), "version: 2\nname: ld\n");
    fs.mkdirSync(suitsDir(), { recursive: true });
    fs.symlinkSync(real, path.join(suitsDir(), "ld"));
    expect(loadSuitDoc("ld").manifest.name).toBe("ld");
    expect(() => saveSuitV2(v2("ld", { skills: ["a"] }))).toThrow(/suit 'ld' is a link; edit its target/);
    expect(fs.lstatSync(path.join(suitsDir(), "ld")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(real, "suit.yaml"), "utf8")).toBe("version: 2\nname: ld\n");
    expect(fs.readdirSync(real)).toEqual(["suit.yaml"]);
  });

  it("save refuses a concurrent edit", () => {
    saveSuitV2(v2("c", { skills: ["a"] }));
    const read = loadSuitDoc("c");
    const theirs = "version: 2\nname: c\nskills: [theirs]\n";
    fs.writeFileSync(suitFile("c"), theirs);
    expect(() => saveSuitV2(v2("c", { skills: ["mine"] }), read.rawHash)).toThrow(/suit 'c' changed since it was read/);
    expect(fs.readFileSync(suitFile("c"), "utf8")).toBe(theirs);
    saveSuitV2(v2("c", { skills: ["mine"] }), loadSuitDoc("c").rawHash);
    expect(loadSuitDoc("c").manifest.skills).toEqual(["mine"]);
    fs.rmSync(suitFile("c"));
    expect(() => saveSuitV2(v2("c"), read.rawHash)).toThrow(/suit 'c' changed since it was read/);
    expect(fs.existsSync(suitFile("c"))).toBe(false);
    fs.mkdirSync(suitFile("c"));
    expect(() => saveSuitV2(v2("c"), read.rawHash)).toThrow(/suit 'c' changed since it was read/);
    expect(fs.statSync(suitFile("c")).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("a linked suit dir is listed read-only", () => {
    const real = path.join(home(), "dotfiles", "lr");
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, "suit.yaml"), "version: 2\nname: lr\n");
    writeSuit("plain", "version: 2\nname: plain\n");
    fs.symlinkSync(real, path.join(suitsDir(), "lr"));
    expect(listSuitNames()).toEqual(["lr", "plain"]);
    const d = loadSuitDoc("lr");
    expect(d).toMatchObject({ version: 2, readOnly: true });
    expect(loadSuitDoc("plain").readOnly).toBe(false);
    expect(() => saveSuitV2(v2("lr", { skills: ["a"] }), d.rawHash)).toThrow(/suit 'lr' is a link; edit its target/);
    expect(fs.readFileSync(path.join(real, "suit.yaml"), "utf8")).toBe("version: 2\nname: lr\n");
  });

  it("returns an empty list when there is no suits dir", () => {
    expect(fs.existsSync(suitsDir())).toBe(false);
    expect(listSuitNames()).toEqual([]);
  });
});

describe("v1 conversion", () => {
  it("moves plugins and claudemd to x-claude with a warning each", () => {
    const { manifest, warnings } = convertV1ToV2(
      { name: "o", description: "d", components: { skills: ["s"], rules: ["r"], plugins: ["p@m"], claudemd: ["c"] } },
      "f",
    );
    expect(manifest).toMatchObject({ version: 2, name: "o", description: "d", skills: ["s"], rules: ["r"] });
    expect(manifest.x.claude).toEqual({ plugins: ["p@m"], claudemd: ["c"] });
    expect(warnings).toEqual([
      "plugins is Claude-only in v1; moved to x-claude",
      "claudemd is Claude-only in v1; moved to x-claude",
    ]);
  });

  it("converts v1 MCP entries to the v2 map", () => {
    const { manifest, warnings } = convertV1ToV2(
      { name: "o", components: { mcp: [{ name: "gh", command: "npx", args: ["-y", "gh"], env: { T: "${T}" } }, { name: "w", type: "http", url: "https://h" }] } },
      "f",
    );
    expect(manifest.mcp).toEqual({
      gh: { transport: "stdio", command: "npx", args: ["-y", "gh"], env: { T: "${T}" } },
      w: { transport: "http", url: "https://h", headers: {} },
    });
    expect(warnings).toEqual([]);
  });

  it("names both entries of a duplicate, also when they differ only by case", () => {
    expect(() => convertV1ToV2({ name: "o", components: { mcp: [{ name: "a", command: "x" }, { name: "A", command: "y" }] } }, "f")).toThrow(
      /duplicate MCP server 'A'.*components\.mcp\[0\].*components\.mcp\[1\]/,
    );
  });

  it("refuses v1 MCP fields v2 can't carry, and bad url schemes", () => {
    expect(() => convertV1ToV2({ name: "o", components: { mcp: [{ name: "a", command: "x", timeout: 5 }] } }, "f")).toThrow(
      /unknown field 'timeout'/,
    );
    expect(() => convertV1ToV2({ name: "o", components: { mcp: [{ name: "a", type: "http", url: "h:1" }] } }, "f")).toThrow(
      /must start with http/,
    );
    expect(() => convertV1ToV2({ name: "o", components: { mcp: [{ command: "x" }] } }, "f")).toThrow(/'name'/);
  });

  it("refuses unknown v1 keys", () => {
    expect(() => convertV1ToV2({ name: "o", extra: 1 }, "f")).toThrow(/unknown field 'extra'/);
    expect(() => convertV1ToV2({ name: "o", components: { widgets: [] } }, "f")).toThrow(/unknown field 'components\.widgets'/);
  });
});

describe("version recognition", () => {
  useTempHome();

  it("a v1 file never gets a v2 'unknown field' error", () => {
    writeSuit("o", "name: o\ncomponents:\n  skills: [s]\n");
    expect(loadSuitDoc("o")).toMatchObject({ version: 1, manifest: { skills: ["s"] } });
    writeSuit("p", "version: 1\nname: p\n");
    expect(loadSuitDoc("p")).toMatchObject({ version: 1, readOnly: true });
  });

  it("a versionless v2-shaped file asks for 'version: 2'", () => {
    writeSuit("q", "name: q\nskills: [s]\n");
    expect(() => loadSuitDoc("q")).toThrow(/add 'version: 2'/);
    writeSuit("r", "version: 3\nname: r\n");
    expect(() => loadSuitDoc("r")).toThrow(/unsupported version 3/);
  });
});

describe("serializeManifestV2", () => {
  it("omits empty defaults and writes scalar permissions", () => {
    const m = parseManifestV2({ version: 2, name: "s", permissions: { shell: "deny", filesystem: "read-only" } }, "f");
    expect(serializeManifestV2(m)).toEqual({
      version: 2,
      name: "s",
      permissions: { filesystem: "read-only", shell: "deny" },
    });
    expect(serializeManifestV2(v2("e"))).toEqual({ version: 2, name: "e" });
  });
});
