import { afterEach, describe, expect, it } from "vitest";
import { adapterFor, ADAPTED_HARNESSES, resolveHarness } from "../../../src/core/adapters/index.js";
import { HarnessUnavailableError } from "../../../src/core/adapters/errors.js";
import { codexAdapter } from "../../../src/core/adapters/codex/index.js";
import { probeCodex, setCodexPlatform } from "../../../src/core/adapters/codex/probe.js";
import { setBinaryResolver, setToolRunner } from "../../../src/core/adapters/run-tool.js";
import { testedNote } from "../../../src/core/adapters/versions.js";
import { fakeCodex } from "../fixtures/fake-codex.js";

afterEach(() => {
  setToolRunner(null);
  setBinaryResolver(null);
  setCodexPlatform(null);
});

describe("codex versions", () => {
  it("is tested on 0.173.0 only", () => {
    expect(testedNote("codex", "0.173.0")).toBeUndefined();
    expect(testedNote("codex", "0.175.0")).toBe("checked on 0.173.0, running 0.175.0");
  });
});

describe("probeCodex on Windows (L4)", () => {
  afterEach(() => setCodexPlatform(null));

  it("refuses with a clear message before it looks for the npm .cmd shim, which Node can't spawn", async () => {
    setCodexPlatform("win32");
    setBinaryResolver(() => {
      throw new Error("must not look for codex");
    });
    await expect(probeCodex()).rejects.toBeInstanceOf(HarnessUnavailableError);
    await expect(probeCodex()).rejects.toThrow(/codex isn't supported on Windows yet/);
  });
});

describe("probeCodex", () => {
  it("the checked codex is tested and uses the native validator", async () => {
    const restore = fakeCodex();
    try {
      const p = await probeCodex();
      expect(p.binary).toBe("/fake/codex");
      expect(p.version).toBe("0.173.0");
      expect(p.tested).toBe(true);
      expect(p.validator).toBe("native");
    } finally {
      restore();
    }
  });

  it("a newer codex probes as untested", async () => {
    const restore = fakeCodex({ version: "0.175.0" });
    try {
      const p = await probeCodex();
      expect(p.version).toBe("0.175.0");
      expect(p.tested).toBe(false);
    } finally {
      restore();
    }
  });

  it("throws HarnessUnavailableError when codex isn't on PATH", async () => {
    setCodexPlatform("linux");
    setBinaryResolver(() => undefined);
    await expect(probeCodex()).rejects.toBeInstanceOf(HarnessUnavailableError);
    await expect(probeCodex()).rejects.toThrow("codex isn't runnable: no codex on PATH");
  });

  it("throws when --version fails or prints no version", async () => {
    let restore = fakeCodex({ versionExit: 2 });
    await expect(probeCodex()).rejects.toThrow(/codex isn't runnable: boom/);
    restore();
    restore = fakeCodex({ versionOut: "hello\n" });
    try {
      await expect(probeCodex()).rejects.toThrow(/codex isn't runnable: no version/);
    } finally {
      restore();
    }
  });

  it("skills and MCP are exclusive, rules append, commands and agents unsupported, on every entry point", async () => {
    const restore = fakeCodex();
    try {
      const p = await probeCodex();
      for (const entry of ["interactive", "resume", "headless"] as const) {
        const c = p.capabilities[entry];
        expect(c.entryPoint).toBe(entry);
        expect(c.surfaces.skills).toMatchObject({ supported: true, visibility: "exclusive" });
        expect(c.surfaces.mcp).toMatchObject({ supported: true, visibility: "exclusive" });
        expect(c.surfaces.rules).toMatchObject({ supported: true, visibility: "additive" });
        expect(c.surfaces.commands.supported).toBe(false);
        expect(c.surfaces.agents.supported).toBe(false);
        expect(c.surfaces.hooks.supported).toBe(true);
        expect(c.rulesMode).toBe("append");
        expect(c.nativeHooks).toBe(false);
        expect(c.hide).toEqual({
          skillOverrides: false,
          enabledPlugins: false,
          strictMcp: false,
          skillsConfig: true,
          mcpEnabled: true,
          pluginEnabled: true,
          bundledSkills: true,
        });
      }
    } finally {
      restore();
    }
  });

  it("swap is resume for interactive and resume, restart for headless", async () => {
    const restore = fakeCodex();
    try {
      const p = await probeCodex();
      expect(p.capabilities.interactive.surfaces.skills.swap).toBe("resume");
      expect(p.capabilities.resume.surfaces.mcp.swap).toBe("resume");
      expect(p.capabilities.headless.surfaces.skills.swap).toBe("restart");
    } finally {
      restore();
    }
  });

  it("shell: prompt is enforceable on interactive and resume only", async () => {
    const restore = fakeCodex();
    try {
      const p = await probeCodex();
      const perm = {
        filesystem: ["read-only", "workspace-write", "full"],
        network: ["deny", "allow"],
        // Codex has no suit-wide tool deny: assessment decides per entry.
        tool_deny: [],
      };
      expect(p.capabilities.interactive.permissions).toEqual({ ...perm, shell: ["deny", "prompt", "allow"] });
      expect(p.capabilities.resume.permissions).toEqual({ ...perm, shell: ["deny", "prompt", "allow"] });
      expect(p.capabilities.headless.permissions).toEqual({ ...perm, shell: ["deny", "allow"] });
    } finally {
      restore();
    }
  });
});

describe("codexAdapter", () => {
  it("owns gpt-*, o-series and codex-* models only", () => {
    const a = codexAdapter();
    for (const m of ["gpt-5", "gpt-5-codex", "o3", "o4-mini", "o", "codex-mini-latest"]) expect(a.ownsModel(m), m).toBe(true);
    for (const m of ["claude-opus-4", "opus", "sonnet", "gemini-2", "oracle", "ollama"]) expect(a.ownsModel(m), m).toBe(false);
  });

  it("has no model tiers, so a tier maps to no model", () => {
    expect(codexAdapter().tiers).toEqual({});
  });
});

describe("registry", () => {
  it("lists codex and builds its adapter", () => {
    expect(ADAPTED_HARNESSES).toEqual(["claude", "codex"]);
    expect(adapterFor("codex").harness).toBe("codex");
    expect(resolveHarness("codex")).toEqual({ ok: true, harness: "codex" });
  });
});
