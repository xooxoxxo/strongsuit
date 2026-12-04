import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../src/core/hash.js";
import { resolveLayers, type LayerLoader } from "../../src/core/layers.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { isWider, mergePermissions, narrowsOrEqual, newlyGrants, parsePermissions, type Permissions } from "../../src/core/manifest/permissions.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { perms, v2 } from "./helpers.js";

describe("parsePermissions", () => {
  it("accepts scalar axes and a tool_deny list", () => {
    expect(parsePermissions({ shell: "prompt", tool_deny: ["WebFetch", "Bash", "Bash"] }, "f")).toEqual({ shell: "prompt", tool_deny: ["Bash", "WebFetch"] });
    expect(perms({ filesystem: "read-only", network: "deny" })).toEqual({ filesystem: "read-only", network: "deny" });
  });

  it("refuses the scoped form with a pointer to the scalar form", () => {
    expect(() => parsePermissions({ shell: { value: "deny", governs: ["agent"] } }, "f")).toThrow("write 'shell: <value>'");
    const err = (() => {
      try {
        parsePermissions({ network: [{ value: "deny", governs: ["mcp"] }] }, "f");
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(ManifestError);
    expect((err as ManifestError).field).toBe("permissions.network");
    expect((err as Error).message).toContain(
      "permissions apply to the agent and its subagents; write 'network: <value>' (scopes were removed, see the design §3.1)",
    );
    expect(() => perms({ tool_deny: [{ value: ["x"], governs: ["agent"] }] })).toThrow("write 'tool_deny: <value>'");
    expect(() => perms({ tool_deny: ["Bash", { value: ["x"], governs: ["agent"] }] })).toThrow("write 'tool_deny: <value>'");
  });

  it("tool_deny: names are non-empty, unpadded strings; a lone string is refused", () => {
    expect(() => perms({ tool_deny: [""] })).toThrow(/tool_deny/);
    expect(() => perms({ tool_deny: "Bash" })).toThrow(/tool_deny/);
    expect(() => perms({ tool_deny: [3] })).toThrow(/tool_deny/);
    // L113: a padded name would be a silently dead deny.
    for (const padded of [" Bash", "Bash ", "\tBash", "Bash\n"]) {
      expect(() => perms({ tool_deny: [padded] }), JSON.stringify(padded)).toThrow(/leading or trailing whitespace/);
    }
    expect(perms({ tool_deny: [] })).toEqual({ tool_deny: [] });
  });

  it("absent and null give an empty object; null axes are omitted, never undefined", () => {
    expect(parsePermissions(undefined, "f")).toEqual({});
    expect(parsePermissions(null, "f")).toEqual({});
    const p = perms({ network: null, shell: "deny" });
    expect(Object.keys(p)).toEqual(["shell"]);
    expect(() => canonicalJson(p)).not.toThrow();
  });

  it("rejects unknown axes, bad values and other shapes", () => {
    expect(() => perms({ sandbox: "on" })).toThrow(/unknown permission 'sandbox'/);
    expect(() => perms({ network: "prompt" })).toThrow(/network/);
    expect(() => perms({ filesystem: "write" })).toThrow(/filesystem/);
    expect(() => perms({ shell: 3 })).toThrow(/shell/);
    expect(() => perms({ shell: ["deny"] })).toThrow(/shell/);
    expect(() => parsePermissions(["deny"], "f")).toThrow(/mapping/);
    expect(() => perms({ shell: 3 })).toThrow(ManifestError);
  });

  it("is wired into parseManifestV2", () => {
    const m = parseManifestV2({ version: 2, name: "p", permissions: { network: "deny" } }, "f");
    expect(m.permissions.network).toBe("deny");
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

describe("newlyGrants", () => {
  it.each<[Permissions, Permissions, boolean]>([
    [{}, { shell: "allow" }, true],
    [{}, { filesystem: "full" }, true],
    [{}, { network: "allow" }, true],
    [{ shell: "prompt" }, { shell: "allow" }, true],
    [{ shell: "allow" }, { shell: "allow", filesystem: "full" }, true],
    [{ shell: "allow" }, { shell: "allow" }, false],
    [{ shell: "allow" }, { shell: "prompt" }, false],
    [{}, { shell: "prompt", filesystem: "workspace-write", network: "deny", tool_deny: ["A"] }, false],
    [{ shell: "allow" }, {}, false],
  ])("newlyGrants(%j, %j) is %s", (a, b, want) => {
    expect(newlyGrants(a, b)).toBe(want);
  });
});

describe("narrowsOrEqual", () => {
  it.each<[Permissions, Permissions, boolean]>([
    [{ shell: "deny" }, { shell: "prompt" }, false],
    [{ tool_deny: ["A", "B"] }, { tool_deny: ["A"] }, false],
    [{ shell: "deny" }, {}, false],
    [{ shell: "prompt" }, { shell: "deny" }, true],
    [{ tool_deny: ["A"] }, { tool_deny: ["A", "B"] }, true],
    [{}, { shell: "allow" }, true],
    [{ tool_deny: ["A"] }, {}, false],
    [{ filesystem: "workspace-write", network: "deny" }, { filesystem: "workspace-write", network: "deny" }, true],
    [{ filesystem: "read-only" }, { filesystem: "full" }, false],
    [{ network: "allow" }, {}, true],
  ])("narrowsOrEqual(%j, %j) is %s", (a, b, want) => {
    expect(narrowsOrEqual(a, b)).toBe(want);
  });

  it("narrowsOrEqual({}, p) is true for every p", () => {
    for (const p of [{}, { shell: "allow" }, { filesystem: "full", network: "allow", tool_deny: [] }, { tool_deny: ["X"] }] as Permissions[]) {
      expect(narrowsOrEqual({}, p), JSON.stringify(p)).toBe(true);
    }
  });
});

describe("mergePermissions", () => {
  it("a deny survives a later allow", () => {
    const r = mergePermissions(perms({ network: "deny" }), perms({ network: "allow" }), { layer: "review", allowWidening: false });
    expect(r.permissions.network).toBe("deny");
    expect(r.warnings).toEqual(["review tried to widen network from deny to allow; kept deny (pass --allow-permission-widening)"]);
  });

  it("with widening allowed, a later wider value wins", () => {
    const r = mergePermissions(perms({ network: "deny" }), perms({ network: "allow" }), { layer: "x", allowWidening: true });
    expect(r.permissions.network).toBe("allow");
    expect(r.warnings).toEqual([]);
  });

  it("a narrowing next always wins; an unset side takes the other", () => {
    const r = mergePermissions(perms({ filesystem: "full" }), perms({ filesystem: "read-only", network: "deny" }), { layer: "x", allowWidening: false });
    expect(r.permissions).toEqual({ filesystem: "read-only", network: "deny" });
    expect(r.warnings).toEqual([]);
    const s = mergePermissions(perms({ shell: "prompt" }), {}, { layer: "x", allowWidening: false });
    expect(s.permissions).toEqual({ shell: "prompt" });
  });

  it("tool_deny never shrinks, even with widening allowed; inputs are not mutated", () => {
    const base = perms({ tool_deny: ["Bash", "Write"] });
    const r = mergePermissions(base, perms({ tool_deny: ["WebFetch", "Bash"] }), { layer: "x", allowWidening: true });
    expect(r.permissions.tool_deny).toEqual(["Bash", "WebFetch", "Write"]);
    r.permissions.tool_deny?.push("Z");
    expect(base.tool_deny).toEqual(["Bash", "Write"]);
  });

  it("a later layer can't widen without the flag", () => {
    const lib: Record<string, Permissions> = { base: perms({ shell: "deny" }), top: perms({ shell: "allow" }) };
    const load: LayerLoader = (n) => ({ manifest: v2(n, { permissions: lib[n] }) });
    expect(() => resolveLayers(["base", "top"], load, { strict: true })).toThrow(/widen/);
    const soft = resolveLayers(["base", "top"], load);
    expect(soft.manifest.permissions.shell).toBe("deny");
    expect(soft.warnings).toEqual(["top tried to widen shell from deny to allow; kept deny (pass --allow-permission-widening)"]);
    expect(resolveLayers(["base", "top"], load, { allowPermissionWidening: true }).manifest.permissions.shell).toBe("allow");
  });
});
