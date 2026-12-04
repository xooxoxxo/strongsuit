import { beforeEach, describe, expect, it } from "vitest";
import { assessFromCaps, type AmbientInventory, type AmbientItem, type Assessment, type Loss } from "../../src/core/adapter.js";
import type { BuiltSuit } from "../../src/core/build.js";
import { digestOf } from "../../src/core/hash.js";
import { classifySupport, lossDigest } from "../../src/core/support.js";
import { builtFrom, builtWithPermissions, fakeCaps, useTempHome } from "./helpers.js";

useTempHome();
let built: BuiltSuit;
beforeEach(async () => {
  built = await builtFrom({ e: { yaml: "", skills: {} } }, "e");
});

const loss = (m: string, waivable = true): Loss => ({ code: "permission-unenforced", message: m, waivable });
const none = (): Assessment => ({ losses: [], skipped: [], additive: [], builtin: [], ownConfig: [] });
const amb = (surface: AmbientItem["surface"], name: string, extra: Partial<AmbientItem> = {}): AmbientItem => ({
  surface,
  name,
  source: "~/.agents",
  executable: false,
  hideable: false,
  builtin: false,
  ...extra,
});
/** `built` with its merged manifest's `x` blocks replaced. */
const withX = (x: BuiltSuit["resolved"]["manifest"]["x"]): BuiltSuit => ({
  ...built,
  resolved: { ...built.resolved, manifest: { ...built.resolved.manifest, x } },
});
const inv = (items: AmbientItem[]): AmbientInventory => ({ items, hash: digestOf(items) });
const all = (r: { blocked: { message: string }[]; degraded: { message: string }[]; warnings: { message: string }[] }): string =>
  [...r.blocked, ...r.degraded, ...r.warnings].map((f) => f.message).join("\n");

describe("lossDigest", () => {
  it("is null with no losses, stable under reordering, and bound to every loss's content", () => {
    expect(lossDigest([])).toBeNull();
    const a = loss("a"),
      b = loss("b");
    expect(lossDigest([a, b])).toMatch(/^[0-9a-f]{64}$/);
    expect(lossDigest([a, b])).toBe(lossDigest([b, a]));
    expect(lossDigest([a, b])).not.toBe(lossDigest([a]));
    expect(lossDigest([a, a])).not.toBe(lossDigest([a]));
    expect(lossDigest([a])).not.toBe(lossDigest([loss("a ")]));
    expect(lossDigest([a])).not.toBe(lossDigest([{ ...a, code: "other" }]));
  });

  it("names can't forge structure: a message that looks like two losses differs from two losses", () => {
    expect(lossDigest([loss('a","message":"b')])).not.toBe(lossDigest([loss("a"), loss("b")]));
    expect(lossDigest([loss("a\nb")])).not.toBe(lossDigest([loss("a"), loss("b")]));
  });
});

describe("classifySupport", () => {
  it("waivable losses block unless consent matches their exact digest", () => {
    const a = { losses: [loss("filesystem=read-only can't be enforced on agy")], skipped: [], additive: [], builtin: [], ownConfig: [] };
    expect(classifySupport(a, built, "agy", {}).blocked).toHaveLength(1);
    expect(classifySupport(a, built, "agy", { degradedConsent: "wrong" }).blocked).toHaveLength(1);
    const ok = classifySupport(a, built, "agy", { degradedConsent: lossDigest(a.losses)! });
    expect(ok).toMatchObject({ blocked: [], degraded: [{ message: a.losses[0].message }] });
    expect(ok.degraded).toEqual([{ code: "permission-unenforced", message: a.losses[0].message }]);
    expect(ok.lossDigest).toBe(lossDigest(a.losses));
  });

  it("non-waivable losses ignore consent", () => {
    const a = { losses: [loss("rules", false)], skipped: [], additive: [], builtin: [], ownConfig: [] };
    const r = classifySupport(a, built, "agy", { degradedConsent: lossDigest(a.losses)! });
    expect(r.blocked).toEqual([{ code: "permission-unenforced", message: "rules" }]);
    expect(r.degraded).toEqual([]);
    // Nothing the owner can waive: no digest to consent to.
    expect(r.lossDigest).toBeNull();
  });

  it("consent binds to the waivable losses only; the non-waivable one still blocks", () => {
    const w = loss("network=deny can't be enforced on agy");
    const a = { ...none(), losses: [loss("rules", false), w] };
    const r = classifySupport(a, built, "agy", { degradedConsent: lossDigest([w])! });
    expect(r.lossDigest).toBe(lossDigest([w]));
    expect(r.blocked.map((f) => f.message)).toEqual(["rules"]);
    expect(r.degraded.map((f) => f.message)).toEqual([w.message]);
  });

  it("a consent for an earlier set of losses doesn't cover a new one", () => {
    const first = [loss("a")];
    const r = classifySupport({ ...none(), losses: [loss("a"), loss("b")] }, built, "agy", { degradedConsent: lossDigest(first)! });
    expect(r.blocked).toHaveLength(2);
    expect(r.degraded).toEqual([]);
  });

  it("strict turns conveniences into blocks; consent doesn't cover them", () => {
    const a = { losses: [], skipped: [{ key: "agents:x", reason: "agents unsupported" }], additive: [], builtin: [], ownConfig: [] };
    expect(classifySupport(a, built, "pi", {}).warnings).toHaveLength(1);
    expect(classifySupport(a, built, "pi", {}).blocked).toEqual([]);
    const strict = classifySupport(a, built, "pi", { strict: true, degradedConsent: "x" });
    expect(strict.blocked).toHaveLength(1);
    expect(strict.blocked[0].message).toContain("agents:x");
    expect(strict.warnings).toEqual([]);
    expect(strict.lossDigest).toBeNull();
  });

  it("one surface-additive warning per surface, listing its ambient items", () => {
    const a = { ...none(), additive: [amb("skills", "s1"), amb("mcp", "m1"), amb("skills", "s2")] };
    const r = classifySupport(a, built, "agy", {});
    expect(r.warnings.map((f) => f.code)).toEqual(["surface-additive", "surface-additive"]);
    expect(r.warnings[0].message).toContain("s1");
    expect(r.warnings[0].message).toContain("s2");
    expect(r.warnings[0].message).not.toContain("m1");
    expect(r.warnings[1].message).toContain("m1");
    expect(classifySupport(a, built, "agy", { strict: true }).blocked).toHaveLength(2);
  });

  it("warns about other harnesses' hooks and layer clashes", () => {
    const suit = { ...withX({ codex: { hooks: { Stop: [] } }, claude: { hooks: {} }, agy: { model: "x" } }), clashes: ["skills:s differs between base and review; using review"] };
    const r = classifySupport(none(), suit, "claude", {});
    expect(r.warnings).toEqual([
      { code: "hook-other-harness", message: "x-codex hooks won't run on claude" },
      { code: "layer-clash", message: "skills:s differs between base and review; using review" },
    ]);
    expect(r.blocked).toEqual([]);
    const strict = classifySupport(none(), suit, "claude", { strict: true });
    expect(strict.blocked.map((f) => f.code)).toEqual(["hook-other-harness", "layer-clash"]);
    expect(strict.warnings).toEqual([]);
  });

  it("a skipped required hook or restriction key blocks; optional ones stay conveniences (I4)", async () => {
    const hooked = await builtFrom({ h: { yaml: "hooks:\n  - {event: stop, command: 'jq .'}\n  - {event: stop, command: 'jq -c .', optional: true}\n", skills: {} } }, "h");
    const [req, opt] = hooked.resolved.hookOrigins.map((x) => `hook:${x.id}`);
    const skipped = [req.toUpperCase(), opt, "permissions", "settings", "x:claude", "xhook:claude:0", "skills:s"].map((key) => ({ key, reason: "unsupported" }));
    const r = classifySupport({ ...none(), skipped }, hooked, "claude", {});
    expect(r.blocked).toEqual(
      [req.toUpperCase(), "permissions", "settings", "x:claude", "xhook:claude:0"].map((key) => ({
        code: "skipped-restriction",
        message: `${key}: unsupported (a restriction can't be skipped)`,
      })),
    );
    expect(r.warnings.map((f) => f.message)).toEqual([`${opt}: unsupported`, "skills:s: unsupported"]);
  });

  it("a builtin entry must be built in and not hideable; anything else blocks (I4)", () => {
    const good = amb("skills", "harness-own", { builtin: true });
    const notBuiltin = amb("skills", "user-skill");
    const hideable = amb("mcp", "fake-builtin", { builtin: true, hideable: true });
    const r = classifySupport({ ...none(), builtin: [good, notBuiltin, hideable] }, built, "claude", {});
    expect(r.blocked).toEqual([
      { code: "builtin-invalid", message: "skills 'user-skill' was listed as a non-hideable built-in item, but it isn't one" },
      { code: "builtin-invalid", message: "MCP servers 'fake-builtin' was listed as a non-hideable built-in item, but it isn't one" },
    ]);
    expect(r.builtins).toEqual([{ code: "builtin-items", message: "claude built-in skills (part of the harness): 'harness-own'" }]);
  });

  it("a suit with nothing to report is clean", () => {
    expect(classifySupport(none(), built, "claude", { strict: true })).toEqual({ blocked: [], degraded: [], warnings: [], builtins: [], listed: [], lossDigest: null });
  });

  it("a built-in executable item is a built-in, never a loss; a non-built-in one is own config, listed and never a loss (correction 14, D8)", () => {
    const exec = (name: string, builtin: boolean): AmbientItem => ({ surface: "skills", name, source: builtin ? "<agy builtin>" : "~/.agents/skills", executable: true, hideable: false, builtin });
    const caps = fakeCaps({ surfaces: { skills: { supported: true, visibility: "cannot-hide", swap: "resume" } } });
    const a = assessFromCaps(built, caps, { items: [exec("swarm", true), exec("ambskill", false)], hash: "h" }, "agy");
    expect(a.losses).toEqual([]);
    expect(a.additive.map((i) => i.name)).toEqual(["ambskill"]);
    expect(a.ownConfig.map((i) => i.name)).toEqual(["ambskill"]);
    expect(a.builtin.map((i) => i.name)).toEqual(["swarm"]);
    const r = classifySupport(a, built, "agy", { strict: true });
    expect(r.blocked).toEqual([]);
    expect(all(r)).toBe("");
    expect(r.listed).toEqual([{ code: "own-config", message: "also active from your agy config: skills: 'ambskill'" }]);
    expect(r.builtins).toEqual([expect.objectContaining({ code: "builtin-items", message: expect.stringContaining("swarm") })]);
    expect(r.lossDigest).toBeNull();
  });

  it("built-ins: one finding per surface, the same with or without strict, never in the digest", () => {
    const a = { ...none(), builtin: [amb("skills", "b1", { builtin: true }), amb("agents", "b2", { builtin: true }), amb("skills", "b3", { builtin: true })] };
    const r = classifySupport(a, built, "agy", {});
    expect(r.builtins.map((f) => f.code)).toEqual(["builtin-items", "builtin-items"]);
    expect(r.builtins[0].message).toMatch(/b1.*b3/);
    expect(r.builtins[1].message).toContain("b2");
    expect(r).toMatchObject({ blocked: [], degraded: [], warnings: [], lossDigest: null });
    expect(classifySupport(a, built, "agy", { strict: true })).toEqual(r);
  });

  it("a built-in item doesn't exempt permissions (correction 14)", async () => {
    const caps = fakeCaps({ permissions: { network: ["allow"] } }); // network: deny can't be enforced
    const item: AmbientItem = { surface: "skills", name: "swarm", source: "<agy builtin>", executable: true, hideable: false, builtin: true };
    const a = assessFromCaps(await builtWithPermissions({ network: "deny" }), caps, { items: [item], hash: "h" }, "agy");
    expect(a.losses).toEqual([expect.objectContaining({ code: "permission-unenforced", message: expect.stringContaining("network=deny") })]);
    const r = classifySupport(a, built, "agy", {});
    expect(r.blocked).toEqual([{ code: "permission-unenforced", message: a.losses[0].message }]);
    expect(r.lossDigest).toBe(lossDigest(a.losses));
  });
});

describe("assessFromCaps: permissions", () => {
  it("one loss per value the table lacks, none for '*'", async () => {
    const built = await builtWithPermissions({ shell: "deny", tool_deny: ["X"], network: "deny" });
    const a = assessFromCaps(built, fakeCaps({ permissions: { network: ["allow"], shell: ["deny"], tool_deny: ["*"] } }), inv([]), "claude");
    expect(a.losses.map((l) => l.message)).toEqual(["network=deny can't be enforced on claude"]);
    expect(a.losses[0]).toEqual({ code: "permission-unenforced", message: "network=deny can't be enforced on claude", waivable: true });
  });

  it("a listed tool_deny set enforces only its names, one loss each", async () => {
    const built = await builtWithPermissions({ tool_deny: ["Bash", "Write", "WebFetch"] });
    const a = assessFromCaps(built, fakeCaps({ permissions: { tool_deny: ["Bash"] } }), inv([]), "agy");
    expect(a.losses.map((l) => l.message)).toEqual(["tool_deny=WebFetch can't be enforced on agy", "tool_deny=Write can't be enforced on agy"]);
  });
});
