import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/core/hash.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { ALL_SCOPES, isWider, mergePermissions, parsePermissions } from "../../src/core/manifest/permissions.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { perms } from "./helpers.js";

describe("parsePermissions", () => {
  it("a scalar covers all scopes; a list targets scopes", () => {
    expect(perms({ filesystem: "read-only" }).filesystem).toEqual({ agent: "read-only", subagents: "read-only", mcp: "read-only", hooks: "read-only" });
    expect(perms({ network: [{ value: "deny", governs: ["mcp"] }, { value: "allow", governs: ["agent"] }] }).network).toEqual({ mcp: "deny", agent: "allow" });
    expect(() => perms({ network: [{ value: "deny", governs: ["mcp"] }, { value: "allow", governs: ["mcp"] }] })).toThrow(/overlap/);
  });

  it("accepts the {value, governs} form and lists every scope in ALL_SCOPES", () => {
    expect(ALL_SCOPES).toEqual(["agent", "subagents", "mcp", "hooks"]);
    expect(perms({ shell: { value: "prompt", governs: ["subagents", "hooks"] } }).shell).toEqual({ subagents: "prompt", hooks: "prompt" });
  });

  it("tool_deny: a string list is the scalar form; a list of objects is scoped; lists are sorted and deduped", () => {
    expect(perms({ tool_deny: ["WebFetch", "Bash", "Bash"] }).tool_deny).toEqual({
      agent: ["Bash", "WebFetch"],
      subagents: ["Bash", "WebFetch"],
      mcp: ["Bash", "WebFetch"],
      hooks: ["Bash", "WebFetch"],
    });
    expect(perms({ tool_deny: [{ value: ["b", "a"], governs: ["agent"] }, { value: ["c"], governs: ["mcp"] }] }).tool_deny).toEqual({
      agent: ["a", "b"],
      mcp: ["c"],
    });
    expect(() => perms({ tool_deny: ["Bash", { value: ["x"], governs: ["agent"] }] })).toThrow(/tool_deny/);
    expect(() => perms({ tool_deny: [""] })).toThrow(/tool_deny/);
    expect(() => perms({ tool_deny: "Bash" })).toThrow(/tool_deny/);
    // L113: a padded name would be a silently dead deny.
    for (const padded of [" Bash", "Bash ", "\tBash", "Bash\n"]) {
      expect(() => perms({ tool_deny: [padded] }), JSON.stringify(padded)).toThrow(ManifestError);
      expect(() => perms({ tool_deny: [{ value: [padded], governs: ["agent"] }] }), JSON.stringify(padded)).toThrow(/leading or trailing whitespace/);
    }
  });

  it("absent and null give an empty object; null axes are omitted, never undefined", () => {
    expect(parsePermissions(undefined, "f")).toEqual({});
    expect(parsePermissions(null, "f")).toEqual({});
    const p = perms({ network: null, shell: "deny" });
    expect(Object.keys(p)).toEqual(["shell"]);
    expect(() => canonicalJson(p)).not.toThrow();
  });

  it("rejects unknown axes, bad values, unknown or missing scopes and other shapes", () => {
    expect(() => perms({ sandbox: "on" })).toThrow(/unknown permission 'sandbox'/);
    expect(() => perms({ network: "prompt" })).toThrow(/network/);
    expect(() => perms({ filesystem: "write" })).toThrow(/filesystem/);
    expect(() => perms({ shell: { value: "deny", governs: ["plugins"] } })).toThrow(/unknown scope 'plugins'/);
    expect(() => perms({ shell: { value: "deny", governs: [] } })).toThrow(/governs/);
    expect(() => perms({ shell: { value: "deny" } })).toThrow(/governs/);
    expect(() => perms({ shell: { value: "deny", governs: ["mcp"], extra: 1 } })).toThrow(/extra/);
    expect(() => perms({ shell: { value: "deny", governs: ["mcp", "mcp"] } })).toThrow(/duplicate scope/);
    expect(() => perms({ shell: 3 })).toThrow(/shell/);
    expect(() => parsePermissions(["deny"], "f")).toThrow(/mapping/);
    expect(() => perms({ shell: 3 })).toThrow(ManifestError);
  });

  it("is wired into parseManifestV2", () => {
    const m = parseManifestV2({ version: 2, name: "p", permissions: { network: "deny" } }, "f");
    expect(m.permissions.network?.hooks).toBe("deny");
    expect(() => parseManifestV2({ version: 2, name: "p", permissions: { network: "maybe" } }, "f")).toThrow(/permissions.network/);
  });
});

describe("isWider", () => {
  it("ranks each axis", () => {
    expect(isWider("filesystem", "read-only", "workspace-write")).toBe(true);
    expect(isWider("filesystem", "full", "workspace-write")).toBe(false);
    expect(isWider("network", "deny", "allow")).toBe(true);
    expect(isWider("network", "allow", "allow")).toBe(false);
    expect(isWider("shell", "deny", "prompt")).toBe(true);
    expect(isWider("shell", "allow", "prompt")).toBe(false);
    expect(() => isWider("shell", "deny", "maybe")).toThrow(/shell/);
  });
});

describe("mergePermissions", () => {
  it("a deny survives a later allow per scope", () => {
    const r = mergePermissions(perms({ network: "deny" }), perms({ network: "allow" }), { layer: "review", allowWidening: false });
    expect(r.permissions.network?.agent).toBe("deny");
    expect(r.warnings).toHaveLength(4);
  });

  it("warns with the layer, axis, scope and both values", () => {
    const r = mergePermissions(perms({ shell: { value: "deny", governs: ["mcp"] } }), perms({ shell: "allow" }), { layer: "review", allowWidening: false });
    expect(r.warnings).toEqual([
      "review tried to widen shell for mcp from deny to allow; kept deny (pass --allow-permission-widening)",
    ]);
    expect(r.permissions.shell).toEqual({ agent: "allow", subagents: "allow", mcp: "deny", hooks: "allow" });
  });

  it("with widening, a later agent allow leaves an earlier MCP deny intact", () => {
    const r = mergePermissions(perms({ network: "deny" }), perms({ network: { value: "allow", governs: ["agent"] } }), { layer: "x", allowWidening: true });
    expect(r.permissions.network).toEqual({ agent: "allow", subagents: "deny", mcp: "deny", hooks: "deny" });
    expect(r.warnings).toEqual([]);
  });

  it("a narrowing next always wins; an unset side takes the other", () => {
    const r = mergePermissions(perms({ filesystem: "full" }), perms({ filesystem: "read-only", network: "deny" }), { layer: "x", allowWidening: false });
    expect(r.permissions.filesystem?.agent).toBe("read-only");
    expect(r.permissions.network?.mcp).toBe("deny");
    expect(r.warnings).toEqual([]);
    const s = mergePermissions(perms({ shell: "prompt" }), {}, { layer: "x", allowWidening: false });
    expect(s.permissions).toEqual(perms({ shell: "prompt" }));
  });

  it("tool_deny unions per scope only", () => {
    const r = mergePermissions(perms({ tool_deny: { value: ["Bash"], governs: ["agent"] } }), perms({ tool_deny: { value: ["WebFetch", "Bash"], governs: ["mcp"] } }), { layer: "x", allowWidening: false });
    expect(r.permissions.tool_deny).toEqual({ agent: ["Bash"], mcp: ["Bash", "WebFetch"] });
  });

  it("tool_deny never shrinks, even with widening allowed; inputs are not mutated", () => {
    const base = perms({ tool_deny: ["Bash", "Write"] });
    const r = mergePermissions(base, perms({ tool_deny: ["Bash"] }), { layer: "x", allowWidening: true });
    expect(r.permissions.tool_deny?.hooks).toEqual(["Bash", "Write"]);
    r.permissions.tool_deny?.agent?.push("Z");
    expect(base.tool_deny?.agent).toEqual(["Bash", "Write"]);
  });
});
