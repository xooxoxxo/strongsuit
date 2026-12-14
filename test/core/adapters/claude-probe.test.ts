import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { CLAUDE_EVENTS_VERSION } from "../../../src/core/adapters/claude/events.js";
import { claudeAdapter } from "../../../src/core/adapters/claude/index.js";
import {
  CLAUDE_OPTIONAL_FLAGS,
  CLAUDE_REQUIRED_FLAGS,
  HarnessUnavailableError,
  helpFlags,
  probeClaude,
} from "../../../src/core/adapters/claude/probe.js";
import { findOnPath, setBinaryResolver, setToolRunner, spawnTool } from "../../../src/core/adapters/run-tool.js";
import { testedNote, VERSIONS } from "../../../src/core/adapters/versions.js";
import { claudeRunnable, fakeClaude, syntheticClaudeHome } from "../helpers.js";

afterEach(() => {
  setToolRunner(null);
  setBinaryResolver(null);
});

describe("versions", () => {
  it("has one claude row, checked 2026-12-04 on 2.1.336", () => {
    expect(VERSIONS.filter((r) => r.harness === "claude")).toEqual([
      { harness: "claude", version: "2.1.336", checked: "2026-12-04", probes: ["help-flags", "plugin-validate", "recorder-check", "skill-overrides-same-name"] },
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
  it("collects option-line flags and their aliases, and bracketed forms anywhere", () => {
    const flags = helpFlags(
      [
        "  --add-dir <directories...>   More dirs",
        "  --bare                       skips --system-prompt[-file],",
        "                               --append-system-prompt[-file], --settings",
        "  -r, --resume [value]         Resume",
        "  --allowedTools, --allowed-tools <tools...>",
        "      Comma or space-separated list",
        "  -d, --debug [filter]         e.g. --debug='!hooks'",
      ].join("\n"),
    );
    expect(flags).toEqual([
      "--add-dir",
      "--allowed-tools",
      "--allowedTools",
      "--append-system-prompt",
      "--append-system-prompt-file",
      "--bare",
      "--debug",
      "--resume",
      "--system-prompt",
      "--system-prompt-file",
    ]);
  });

  it("a flag only mentioned in prose isn't found, even at the start of a wrapped line", () => {
    const flags = helpFlags(
      [
        "  --mcp-config <configs...>    Load MCP servers.",
        "                               Note: --strict-mcp-config was removed",
        "  --restricted                 ignores settings; add",
        "                               --plugin-dir to load one",
      ].join("\n"),
    );
    expect(flags).toEqual(["--mcp-config", "--restricted"]);
  });
});

/** An executable script that ignores SIGTERM and sleeps 4 s; removed when the test finishes. */
function hungScript(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-hung-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, "#!/bin/sh\ntrap '' TERM\nsleep 4\n", { mode: 0o755 });
  return bin;
}

describe("findOnPath", () => {
  /** A dir holding `names`, each an executable file. */
  function binDir(names: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-path-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const n of names) fs.writeFileSync(path.join(dir, n), "x", { mode: 0o755 });
    return dir;
  }

  it("on win32 a bare name is looked up with each PATHEXT suffix only, never as the extensionless shim", () => {
    const dir = binDir(["claude", "claude.CMD", "claude.EXE"]);
    expect(findOnPath("claude", { pathEnv: dir, platform: "win32", pathExt: ".COM;.EXE;.BAT;.CMD" })).toBe(path.join(dir, "claude.EXE"));
    expect(findOnPath("claude", { pathEnv: dir, platform: "win32", pathExt: ".CMD;.EXE" })).toBe(path.join(dir, "claude.CMD"));
    // An unset PATHEXT is cmd's default; a name with a suffix is taken as given.
    const bat = binDir(["claude", "claude.BAT"]);
    expect(findOnPath("claude", { pathEnv: bat, platform: "win32", pathExt: "" })).toBe(path.join(bat, "claude.BAT"));
    expect(findOnPath("claude.CMD", { pathEnv: dir, platform: "win32", pathExt: ".EXE" })).toBe(path.join(dir, "claude.CMD"));
    expect(findOnPath("claude", { pathEnv: binDir(["claude"]), platform: "win32", pathExt: ".EXE" })).toBeUndefined();
  });

  it("elsewhere PATHEXT plays no part and the first PATH dir with the name wins", () => {
    const a = binDir(["claude.EXE"]);
    const b = binDir(["claude"]);
    expect(findOnPath("claude", { pathEnv: [a, "", b].join(path.delimiter), platform: "linux", pathExt: ".EXE" })).toBe(path.join(b, "claude"));
    expect(findOnPath("claude", { pathEnv: a, platform: "linux" })).toBeUndefined();
  });
});

describe("runTool", () => {
  it.skipIf(process.platform === "win32")("kills a tool that ignores SIGTERM at the timeout", () => {
    const started = Date.now();
    const r = spawnTool(hungScript(), [], { timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(2500);
    expect(r.status).toBeNull();
    expect(r.stderr).toBe("timed out after 0.3 s");
  });
});

describe("probeClaude", () => {
  it("the checked Claude with every flag is tested, with full capabilities on all three entry points", async () => {
    const restore = fakeClaude();
    try {
      const p = await probeClaude();
      // The binary the resolver gave, verbatim (the fake's is a POSIX spelling on every platform).
      expect(p.binary).toBe("/fake/claude");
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
        expect(c.hide).toEqual({
          skillOverrides: true,
          enabledPlugins: true,
          strictMcp: true,
          skillsConfig: false,
          mcpEnabled: false,
          pluginEnabled: false,
          bundledSkills: false,
        });
        expect(c.permissions).toEqual({
          filesystem: ["read-only", "full"],
          network: ["allow"],
          shell: ["deny", "prompt", "allow"],
          tool_deny: ["*"],
        });
        for (const f of [...CLAUDE_REQUIRED_FLAGS, ...CLAUDE_OPTIONAL_FLAGS]) expect(c.flags).toContain(f);
      }
    } finally {
      restore();
    }
  });

  it("a Claude without --strict-mcp-config lowers hide.strictMcp and records the flags it has", async () => {
    const restore = fakeClaude({ helpWithout: ["--strict-mcp-config"] });
    try {
      const p = await probeClaude();
      expect(p.capabilities.interactive.hide.strictMcp).toBe(false);
      expect(p.capabilities.interactive.hide.skillOverrides).toBe(true);
      expect(p.capabilities.interactive.flags).not.toContain("--strict-mcp-config");
      expect(p.capabilities.interactive.flags).toContain("--plugin-dir");
    } finally {
      restore();
    }
  });

  it("a Claude without --append-system-prompt-file has rulesMode unsupported", async () => {
    const restore = fakeClaude({ helpWithout: ["--append-system-prompt-file"] });
    try {
      const p = await probeClaude();
      for (const entry of ["interactive", "resume", "headless"] as const) {
        expect(p.capabilities[entry].rulesMode).toBe("unsupported");
      }
      expect(p.capabilities.interactive.flags).toContain("--append-system-prompt");
      expect(p.capabilities.interactive.flags).not.toContain("--append-system-prompt-file");
    } finally {
      restore();
    }
  });

  it("a Claude without --plugin-dir supports neither skills nor commands", async () => {
    const restore = fakeClaude({ helpWithout: ["--plugin-dir"] });
    try {
      const p = await probeClaude();
      const s = p.capabilities.headless.surfaces;
      expect(s.skills.supported).toBe(false);
      expect(s.commands.supported).toBe(false);
      expect(s.agents.supported).toBe(true);
      expect(s.mcp.supported).toBe(true);
    } finally {
      restore();
    }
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
    try {
      const p = await probeClaude();
      expect(p.version).toBe("2.1.340");
      expect(p.tested).toBe(false);
      expect(p.validator).toBe("native");
      expect(testedNote("claude", p.version)).toBe("checked on 2.1.336, running 2.1.340");
    } finally {
      restore();
    }
  });

  it("a Claude whose plugin validate fails falls back to the schema probe", async () => {
    const restore = fakeClaude({ validateExit: 1 });
    try {
      const p = await probeClaude();
      expect(p.validator).toBe("schema-probe");
    } finally {
      restore();
    }
  });

  it("a Claude that doesn't run is unavailable with its first stderr line", async () => {
    setBinaryResolver(() => "/fake/claude");
    setToolRunner(() => ({ status: 1, stdout: "", stderr: "boom: bad install\nmore detail\n" }));
    await expect(probeClaude()).rejects.toThrow(new HarnessUnavailableError("claude isn't runnable: boom: bad install"));
  });

  it("a Claude that doesn't finish is unavailable, naming the command", async () => {
    setBinaryResolver(() => "/fake/claude");
    setToolRunner(() => ({ status: null, stdout: "", stderr: "" }));
    await expect(probeClaude()).rejects.toThrow(new HarnessUnavailableError("claude isn't runnable: `claude --version` didn't finish"));
  });

  it.skipIf(process.platform === "win32")("a hung claude that ignores SIGTERM is killed at the timeout and is unavailable", async () => {
    const bin = hungScript();
    setBinaryResolver(() => bin);
    setToolRunner((b, a, o) => spawnTool(b, a, { ...o, timeoutMs: 300 }));
    const started = Date.now();
    const err = await probeClaude().catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(err).toBeInstanceOf(HarnessUnavailableError);
    expect((err as Error).message).toBe("claude isn't runnable: `claude --version` didn't finish (timed out after 0.3 s)");
  });

  it("no claude on PATH is unavailable", async () => {
    setBinaryResolver(() => undefined);
    await expect(probeClaude()).rejects.toBeInstanceOf(HarnessUnavailableError);
    await expect(probeClaude()).rejects.toThrow(/^claude isn't runnable: /);
  });

  it("the adapter probes and parses arguments", async () => {
    const restore = fakeClaude();
    try {
      const a = claudeAdapter();
      const p = await a.probe();
      expect(a.harness).toBe("claude");
      expect(p.version).toBe("2.1.336");
      expect(a.parseArgs([])).toEqual({ refused: [], kept: [], headless: false });
    } finally {
      restore();
    }
  });

  it.skipIf(!claudeRunnable)("the real claude probes to an absolute binary with every required flag", async () => {
    syntheticClaudeHome({});
    const p = await probeClaude();
    expect(path.isAbsolute(p.binary)).toBe(true);
    expect(p.version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const f of CLAUDE_REQUIRED_FLAGS) expect(p.capabilities.interactive.flags).toContain(f);
    // On the checked version every optional flag is found too: --append-system-prompt-file only as a bracketed form in prose.
    if (p.tested) for (const f of CLAUDE_OPTIONAL_FLAGS) expect(p.capabilities.interactive.flags).toContain(f);
  });
});
