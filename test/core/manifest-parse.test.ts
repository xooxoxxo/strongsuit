import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/core/hash.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { serializeManifestV2 } from "../../src/core/manifest/serialize.js";
import { checkName, checkNameList, HARNESSES, ManifestError } from "../../src/core/manifest/types.js";
import { convertV1ToV2 } from "../../src/core/manifest/v1.js";
import { v2 } from "./helpers.js";

const parse = (d: object) => parseManifestV2(d, "suit.yaml");

describe("parseManifestV2", () => {
  it("normalizes a minimal manifest", () =>
    expect(parse({ version: 2, name: "r" })).toEqual({
      version: 2,
      name: "r",
      tags: [],
      extends: [],
      skills: [],
      commands: [],
      agents: [],
      rules: [],
      mcp: {},
      hooks: [],
      permissions: {},
      x: {},
    }));

  it("omits absent optionals: no undefined values, canonicalJson accepts it", () => {
    const m = parse({ version: 2, name: "r" });
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
    expect(Object.values(m)).not.toContain(undefined);
    for (const k of ["description", "inherit", "gateway", "control_server", "auto_swap", "model"]) {
      expect(Object.prototype.hasOwnProperty.call(m, k)).toBe(false);
    }
    expect(() => canonicalJson(m)).not.toThrow();
  });

  it("keeps every field a full manifest sets", () => {
    const m = parse({
      version: 2,
      name: "full",
      description: "d",
      tags: ["web", "ts"],
      extends: ["base", "extra"],
      inherit: "ambient",
      gateway: true,
      control_server: false,
      auto_swap: "deny",
      skills: ["git"],
      commands: ["c"],
      agents: ["a"],
      rules: ["r"],
      "x-codex": { model_reasoning_effort: "high" },
      "x-claude": {},
    });
    expect(m).toMatchObject({
      description: "d",
      tags: ["web", "ts"],
      extends: ["base", "extra"],
      inherit: "ambient",
      gateway: true,
      control_server: false,
      auto_swap: "deny",
      skills: ["git"],
      commands: ["c"],
      agents: ["a"],
      rules: ["r"],
    });
    expect(m.x).toEqual({ codex: { model_reasoning_effort: "high" }, claude: {} });
    expect(() => canonicalJson(m)).not.toThrow();
  });

  it("rejects unknown keys and unknown harnesses", () => {
    expect(() => parse({ version: 2, name: "r", components: {} })).toThrow(/unknown field 'components'/);
    expect(() => parse({ version: 2, name: "r", "x-foo": {} })).toThrow(/unknown harness 'foo'/);
    expect(() => parse({ version: 2, name: "r", "x-codex": [] })).toThrow(/x-codex must be an object/);
    expect(() => parse({ version: 2, name: "r", "x-codex": null })).toThrow(/x-codex must be an object/);
    expect(() => parse({ version: 2, name: "r", "x-codex": new Date() })).toThrow(/x-codex must be an object/);
  });

  it("accepts an x- block for every harness", () => {
    for (const h of HARNESSES) {
      expect(parse({ version: 2, name: "r", [`x-${h}`]: { k: 1 } }).x[h]).toEqual({ k: 1 });
    }
  });

  it("requires version 2 and a plain-object document", () => {
    expect(() => parse({ name: "r" })).toThrow(/version/);
    expect(() => parse({ version: 1, name: "r" })).toThrow(/version/);
    expect(() => parse({ version: "2", name: "r" })).toThrow(/version/);
    expect(() => parseManifestV2(null, "suit.yaml")).toThrow(ManifestError);
    expect(() => parseManifestV2([], "suit.yaml")).toThrow(ManifestError);
    expect(() => parseManifestV2("x", "suit.yaml")).toThrow(ManifestError);
    expect(() => parse({ version: 2 })).toThrow(/name/);
  });

  it.each(["../evil", "a/b", "trail.", "CON", "nul", "-lead"])("rejects name %s", (n) =>
    expect(() => parse({ version: 2, name: n })).toThrow(ManifestError),
  );

  it("rejects case-fold duplicates", () =>
    expect(() => parse({ version: 2, name: "r", skills: ["Git", "git"] })).toThrow(/skills/));

  it("validates component lists", () => {
    expect(() => parse({ version: 2, name: "r", rules: "one" })).toThrow(/rules/);
    expect(() => parse({ version: 2, name: "r", agents: ["ok", "a/b"] })).toThrow(/agents/);
    expect(() => parse({ version: 2, name: "r", commands: [1] })).toThrow(/commands/);
  });

  it("accepts extends as a string; validates enums and tags", () => {
    expect(parse({ version: 2, name: "r", extends: "base" }).extends).toEqual(["base"]);
    expect(() => parse({ version: 2, name: "r", inherit: "all" })).toThrow(/inherit/);
    expect(() => parse({ version: 2, name: "r", auto_swap: "yes" })).toThrow(/auto_swap/);
    expect(() => parse({ version: 2, name: "r", tags: [""] })).toThrow(/tags/);
    expect(() => parse({ version: 2, name: "r", tags: "web" })).toThrow(/tags/);
    expect(() => parse({ version: 2, name: "r", gateway: "yes" })).toThrow(/gateway/);
    expect(() => parse({ version: 2, name: "r", control_server: 1 })).toThrow(/control_server/);
    expect(() => parse({ version: 2, name: "r", description: 3 })).toThrow(/description/);
    expect(() => parse({ version: 2, name: "r", extends: "../up" })).toThrow(/extends/);
  });

  it("keeps a name like constructor safe", () =>
    expect(parse({ version: 2, name: "constructor" }).name).toBe("constructor"));

  it("errors carry file and field", () => {
    try {
      parse({ version: 2, name: "r", inherit: "all" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ManifestError);
      expect((e as ManifestError).file).toBe("suit.yaml");
      expect((e as ManifestError).field).toBe("inherit");
      expect((e as ManifestError).message).toContain("suit.yaml");
    }
  });

  it("accepts empty mcp/hooks/permissions; refuses content that fails its check", () => {
    const m = parse({ version: 2, name: "r", mcp: {}, hooks: [], permissions: {} });
    expect(m.mcp).toEqual({});
    expect(Object.getPrototypeOf(m.mcp)).toBeNull();
    expect(m.hooks).toEqual([]);
    expect(m.permissions).toEqual({});
    expect(() => parse({ version: 2, name: "r", mcp: [] })).toThrow(/mcp/);
    expect(() => parse({ version: 2, name: "r", hooks: {} })).toThrow(/hooks/);
    expect(() => parse({ version: 2, name: "r", mcp: { s: { command: "" } } })).toThrow(/mcp/);
    expect(() => parse({ version: 2, name: "r", hooks: [{ command: "x" }] })).toThrow(/hooks/);
    expect(parse({ version: 2, name: "r", permissions: { shell: "deny" } }).permissions.shell).toBe("deny");
    expect(() => parse({ version: 2, name: "r", permissions: { shell: "maybe" } })).toThrow(/permissions/);
    expect(() => parse({ version: 2, name: "r", model: 5 })).toThrow(/model/);
  });

  it("serialize round-trips scalar permissions", () => {
    const permissions = { filesystem: "workspace-write", network: "deny", shell: "prompt", tool_deny: ["WebFetch", "Bash"] };
    const m = parse({ version: 2, name: "r", permissions });
    const doc = serializeManifestV2(m);
    expect(doc.permissions).toEqual({ filesystem: "workspace-write", network: "deny", shell: "prompt", tool_deny: ["Bash", "WebFetch"] });
    expect(parse(doc)).toEqual(m);
  });
});

describe("checkName / checkNameList", () => {
  it("accepts ordinary names and returns them", () => {
    expect(checkName("git-tools_v1.2", "skills", "f")).toBe("git-tools_v1.2");
    expect(checkName("a".repeat(128), "skills", "f")).toHaveLength(128);
    expect(checkName("console", "skills", "f")).toBe("console");
    expect(checkName("COM10", "skills", "f")).toBe("COM10");
  });

  it.each(["", "a".repeat(129), ".hidden", "a b", "a\\b", "LPT1", "com9", "Aux", "prn", "con.txt", 5, null])(
    "rejects %s",
    (n) => expect(() => checkName(n, "skills", "f")).toThrow(ManifestError),
  );

  it("returns a fresh list and rejects non-arrays and duplicates", () => {
    const input = ["a", "b"];
    const out = checkNameList(input, "rules", "f");
    expect(out).toEqual(["a", "b"]);
    expect(out).not.toBe(input);
    expect(() => checkNameList("a", "rules", "f")).toThrow(/rules/);
    expect(() => checkNameList(["a", "a"], "rules", "f")).toThrow(/duplicate/);
  });
});

describe("v2 helper", () => {
  it("builds a parsed manifest with overrides", () => {
    const m = v2("s", { skills: ["git"] });
    expect(m.name).toBe("s");
    expect(m.version).toBe(2);
    expect(m.skills).toEqual(["git"]);
    expect(m.rules).toEqual([]);
  });
});

describe("convertV1ToV2 hooks", () => {
  it("groups the flat v1 hook list into x-claude's settings shape", () => {
    const { manifest, warnings } = convertV1ToV2(
      { name: "o", components: { hooks: [{ event: "PreToolUse", matcher: "Bash", command: "echo hi", timeout: 5 }, { event: "Stop", command: "jq ." }] } },
      "f",
    );
    expect(manifest.x.claude).toEqual({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi", timeout: 5 }] }],
        Stop: [{ hooks: [{ type: "command", command: "jq ." }] }],
      },
    });
    expect(warnings).toEqual(["hooks is Claude-only in v1; moved to x-claude"]);
  });

  it("a malformed entry is a ManifestError naming its index", () => {
    const bad = (hooks: unknown) => () => convertV1ToV2({ name: "o", components: { hooks } }, "f");
    expect(bad([{ event: "Stop", command: "a" }, "x"])).toThrow(ManifestError);
    expect(bad([{ event: "Stop", command: "a" }, "x"])).toThrow(/components\.hooks\[1\] must be a mapping/);
    expect(bad([{ command: "a" }])).toThrow(/components\.hooks\[0\]: 'event'/);
    expect(bad([{ event: "Stop", command: "a", timeout: -1 }])).toThrow(/components\.hooks\[0\]: 'timeout'/);
  });

  it("claudemd stays in x-claude for stage to refuse", () => {
    expect(convertV1ToV2({ name: "o", components: { claudemd: ["c"] } }, "f").manifest.x.claude).toEqual({ claudemd: ["c"] });
  });
});
