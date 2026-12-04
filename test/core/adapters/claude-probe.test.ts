import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_EVENTS_VERSION } from "../../../src/core/adapters/claude/events.js";
import { claudeAdapter } from "../../../src/core/adapters/claude/index.js";
import {
  CLAUDE_OPTIONAL_FLAGS,
  CLAUDE_REQUIRED_FLAGS,
  HarnessUnavailableError,
  helpFlags,
  probeClaude,
} from "../../../src/core/adapters/claude/probe.js";
import { setBinaryResolver, setToolRunner } from "../../../src/core/adapters/run-tool.js";
import { testedNote, VERSIONS } from "../../../src/core/adapters/versions.js";
import { claudeRunnable, fakeClaude, syntheticClaudeHome } from "../helpers.js";

afterEach(() => {
  setToolRunner(null);
  setBinaryResolver(null);
});

describe("versions", () => {
  it("has one claude row, checked 2026-12-04 on 2.1.336", () => {
    expect(VERSIONS.filter((r) => r.harness === "claude")).toEqual([
      { harness: "claude", version: "2.1.336", checked: "2026-12-04", probes: ["help-flags", "plugin-validate", "recorder-check"] },
    ]);
  });
  it("testedNote is undefined on the checked version and names both otherwise", () => {
    expect(testedNote("claude", "2.1.336")).toBeUndefined();
    expect(testedNote("claude", "2.1.340")).toBe("checked on 2.1.336, running 2.1.340");
  });
  it("the native event list points at the claude row", () => {
    expect(CLAUDE_EVENTS_VERSION).toBe(VERSIONS.find((r) => r.harness === "claude")!.version);
  });
});

describe("helpFlags", () => {
  it("collects every long flag, expanding bracketed forms", () => {
    const flags = helpFlags(
      [
        "  --add-dir <directories...>   More dirs",
        "  --bare                       skips --system-prompt[-file],",
        "                               --append-system-prompt[-file], --settings",
        "  -r, --resume [value]         Resume",
        "  -d, --debug [filter]         e.g. --debug='!hooks'",
      ].join("\n"),
    );
    expect(flags).toEqual([
      "--add-dir",
      "--append-system-prompt",
      "--append-system-prompt-file",
      "--bare",
      "--debug",
      "--resume",
      "--settings",
      "--system-prompt",
      "--system-prompt-file",
    ]);
  });
});

describe("probeClaude", () => {
  it("the checked Claude with every flag is tested, with full capabilities on all three entry points", async () => {
    const restore = fakeClaude();
    const p = await probeClaude();
    restore();
    expect(p.binary).toBe(path.resolve("/fake/claude"));
    expect(p.version).toBe("2.1.336");
    expect(p.tested).toBe(true);
    expect(p.validator).toBe("native");
    for (const entry of ["interactive", "resume", "headless"] as const) {
      const c = p.capabilities[entry];
      expect(c.entryPoint).toBe(entry);
      expect(c.surfaces).toEqual({
        skills: { supported: true, visibility: "exclusive", swap: "resume" },
        mcp: { supported: true, visibility: "exclusive", swap: "resume" },
        hooks: { supported: true, visibility: "exclusive", swap: "resume" },
        commands: { supported: true, visibility: "additive", swap: "resume" },
        agents: { supported: true, visibility: "additive", swap: "resume" },
        rules: { supported: true, visibility: "additive", swap: "resume" },
      });
      expect(c.rulesMode).toBe("append");
      expect(c.nativeHooks).toBe(true);
      expect(c.hookEvents).toEqual(["session_start", "prompt_submit", "pre_tool_use", "post_tool_use", "stop", "session_end"]);
      expect(c.hide).toEqual({ skillOverrides: true, enabledPlugins: true, strictMcp: true });
      expect(c.permissions).toEqual({
        filesystem: ["read-only", "full"],
        network: ["allow"],
        shell: ["deny", "prompt", "allow"],
        tool_deny: ["*"],
      });
      for (const f of [...CLAUDE_REQUIRED_FLAGS, ...CLAUDE_OPTIONAL_FLAGS]) expect(c.flags).toContain(f);
    }
  });

  it("a Claude without --strict-mcp-config lowers hide.strictMcp and records the flags it has", async () => {
    const restore = fakeClaude({ helpWithout: ["--strict-mcp-config"] });
    const p = await probeClaude();
    restore();
    expect(p.capabilities.interactive.hide.strictMcp).toBe(false);
    expect(p.capabilities.interactive.hide.skillOverrides).toBe(true);
    expect(p.capabilities.interactive.flags).not.toContain("--strict-mcp-config");
    expect(p.capabilities.interactive.flags).toContain("--plugin-dir");
  });

  it("a Claude without --append-system-prompt-file has rulesMode unsupported", async () => {
    const restore = fakeClaude({ helpWithout: ["--append-system-prompt-file"] });
    const p = await probeClaude();
    restore();
    for (const entry of ["interactive", "resume", "headless"] as const) {
      expect(p.capabilities[entry].rulesMode).toBe("unsupported");
    }
    expect(p.capabilities.interactive.flags).toContain("--append-system-prompt");
    expect(p.capabilities.interactive.flags).not.toContain("--append-system-prompt-file");
  });

  it("a Claude without --plugin-dir supports neither skills nor commands", async () => {
    const restore = fakeClaude({ helpWithout: ["--plugin-dir"] });
    const p = await probeClaude();
    restore();
    const s = p.capabilities.headless.surfaces;
    expect(s.skills.supported).toBe(false);
    expect(s.commands.supported).toBe(false);
    expect(s.agents.supported).toBe(true);
    expect(s.mcp.supported).toBe(true);
  });

  for (const flag of ["--settings", "--mcp-config", "--agents", "--session-id", "--resume"]) {
    it(`a Claude without ${flag} is unavailable, naming the flag`, async () => {
      const restore = fakeClaude({ version: "2.1.400", helpWithout: [flag] });
      try {
        const err = await probeClaude().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HarnessUnavailableError);
        expect((err as Error).message).toBe(`claude 2.1.400 lacks ${flag}, which strongsuit needs`);
      } finally {
        restore();
      }
    });
  }

  it("a newer Claude with all flags is untested with a native validator", async () => {
    const restore = fakeClaude({ version: "2.1.340" });
    const p = await probeClaude();
    restore();
    expect(p.version).toBe("2.1.340");
    expect(p.tested).toBe(false);
    expect(p.validator).toBe("native");
    expect(testedNote("claude", p.version)).toBe("checked on 2.1.336, running 2.1.340");
  });

  it("a Claude whose plugin validate fails falls back to the schema probe", async () => {
    const restore = fakeClaude({ validateExit: 1 });
    const p = await probeClaude();
    restore();
    expect(p.validator).toBe("schema-probe");
  });

  it("a Claude that doesn't run is unavailable with its first stderr line", async () => {
    setBinaryResolver(() => "/fake/claude");
    setToolRunner(() => ({ status: 1, stdout: "", stderr: "boom: bad install\nmore detail\n" }));
    await expect(probeClaude()).rejects.toThrow(new HarnessUnavailableError("claude isn't runnable: boom: bad install"));
  });

  it("no claude on PATH is unavailable", async () => {
    setBinaryResolver(() => undefined);
    await expect(probeClaude()).rejects.toBeInstanceOf(HarnessUnavailableError);
    await expect(probeClaude()).rejects.toThrow(/^claude isn't runnable: /);
  });

  it("the adapter probes and inventories; the rest isn't implemented yet", async () => {
    const restore = fakeClaude();
    const a = claudeAdapter();
    const p = await a.probe();
    restore();
    expect(a.harness).toBe("claude");
    expect(p.version).toBe("2.1.336");
    expect(() => a.parseArgs([])).toThrow("not yet implemented");
  });

  it.skipIf(!claudeRunnable)("the real claude probes to an absolute binary with every required flag", async () => {
    syntheticClaudeHome({});
    const p = await probeClaude();
    expect(path.isAbsolute(p.binary)).toBe(true);
    expect(p.version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const f of CLAUDE_REQUIRED_FLAGS) expect(p.capabilities.interactive.flags).toContain(f);
  });
});
