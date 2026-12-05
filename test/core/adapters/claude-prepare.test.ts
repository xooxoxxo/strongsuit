/**
 * The Claude adapter through the public `prepare()` (plan Task 12), with a
 * stubbed `claude` (`fakeClaude`, no claude on PATH needed: ruling R5) and a
 * synthetic `HOME`, so the real `~/.claude` is never read.
 */

import { afterEach, describe, expect, it } from "vitest";
import { claudeAdapter } from "../../../src/core/adapters/claude/index.js";
import { setBinaryResolver, setToolRunner } from "../../../src/core/adapters/run-tool.js";
import { prepare, type PrepareResult } from "../../../src/core/prepare.js";
import { fakeClaude, fakeResolver, outsideDir, preparedWith, syntheticClaudeHome, useTempHome, type LayerFixture } from "../helpers.js";

useTempHome();

afterEach(() => {
  setToolRunner(null);
  setBinaryResolver(null);
});

const PLAIN: Record<string, LayerFixture> = { s: { yaml: "mcp: {plain: {command: node}}\n", skills: {} } };

function ok(r: PrepareResult): Extract<PrepareResult, { ok: true }> {
  if (!r.ok) throw new Error(`prepare: ${r.reason}: ${r.details.join("; ")}`);
  return r;
}

describe("claude prepare", () => {
  it("a missing --strict-mcp-config launches without it and lists the ambient servers", async () => {
    syntheticClaudeHome({ ".claude.json": JSON.stringify({ mcpServers: { ambsrv: { command: "amb" } } }) });
    fakeClaude({ helpWithout: ["--strict-mcp-config"] });
    const r = ok(await preparedWith(claudeAdapter(), PLAIN, "s"));
    expect(r.compiled.args).not.toContain("--strict-mcp-config");
    expect(r.support.listed.map((f) => f.message).join("\n")).toContain("MCP servers: 'ambsrv'");

    // With the flag the ambient server is hidden, not listed.
    fakeClaude();
    const hidden = ok(await prepare({ spec: "s", adapter: claudeAdapter(), cwd: outsideDir(), args: [], resume: false, flags: {}, resolver: fakeResolver }));
    expect(hidden.compiled.args).toContain("--strict-mcp-config");
    expect(hidden.support.listed.map((f) => f.message).join("\n")).not.toContain("ambsrv");
  });

  it("a missing --append-system-prompt-file blocks", async () => {
    syntheticClaudeHome({});
    fakeClaude({ helpWithout: ["--append-system-prompt-file"] });
    const r = await preparedWith(claudeAdapter(), PLAIN, "s");
    expect(r).toEqual({ ok: false, reason: "blocked", details: ["claude has no rules to append to; suit rules and the notice must append (spec §3.1)"] });
  });

  it("a newer Claude launches with the tested note", async () => {
    syntheticClaudeHome({});
    fakeClaude({ version: "2.1.340" });
    const r = ok(await preparedWith(claudeAdapter(), PLAIN, "s"));
    expect(r.probe.tested).toBe(false);
    expect(r.notes).toContainEqual({ level: "warn", code: "untested-version", message: "not yet tested on v2.1.340" });
  });

  it("read-only with shell prompt is a waivable loss; with shell deny it isn't", async () => {
    syntheticClaudeHome({});
    fakeClaude();
    const loss = "filesystem=read-only can't be enforced on claude while shell is prompt";
    const r = await preparedWith(claudeAdapter(), { ro: { yaml: "permissions: {filesystem: read-only, shell: prompt}\n", skills: {} } }, "ro");
    if (r.ok || r.reason !== "blocked") throw new Error("expected a block");
    expect(r.details).toEqual([loss]);
    expect(r.lossDigest).toMatch(/^[0-9a-f]{64}$/);
    // Consent to that digest waives it.
    const waived = ok(
      await prepare({ spec: "ro", adapter: claudeAdapter(), cwd: outsideDir(), args: [], resume: false, flags: { degradedConsent: r.lossDigest }, resolver: fakeResolver }),
    );
    expect(waived.support.degraded).toEqual([{ code: "permission-unenforced", message: loss }]);

    const deny = ok(await preparedWith(claudeAdapter(), { rd: { yaml: "permissions: {filesystem: read-only, shell: deny}\n", skills: {} } }, "rd"));
    expect(deny.support.degraded).toEqual([]);
    expect(deny.support.blocked).toEqual([]);
  });

  it("a stdio server's cwd blocks without consent and launches with the loss digest (R50)", async () => {
    syntheticClaudeHome({});
    fakeClaude();
    const out = outsideDir();
    const r = await preparedWith(claudeAdapter(), { c: { yaml: `mcp: {srv: {command: node, cwd: '${out}'}}\n`, skills: {} } }, "c");
    if (r.ok || r.reason !== "blocked") throw new Error("expected a block");
    expect(r.details).toEqual([`claude 2.1.336 starts MCP server 'srv' in the session directory, not ${out}`]);
    const waived = ok(
      await prepare({ spec: "c", adapter: claudeAdapter(), cwd: outsideDir(), args: [], resume: false, flags: { degradedConsent: r.lossDigest }, resolver: fakeResolver }),
    );
    expect(waived.support.degraded).toEqual([{ code: "other", message: `claude 2.1.336 starts MCP server 'srv' in the session directory, not ${out}` }]);
  });

  it("read-only with no shell setting is the same loss", async () => {
    syntheticClaudeHome({});
    fakeClaude();
    const r = await preparedWith(claudeAdapter(), { ro: { yaml: "permissions: {filesystem: read-only}\n", skills: {} } }, "ro");
    expect(r.ok ? [] : r.details).toEqual(["filesystem=read-only can't be enforced on claude while shell is unset"]);
  });

  it("a refused argument blocks before anything else, even after -- (P28)", async () => {
    syntheticClaudeHome({});
    fakeClaude();
    await preparedWith(claudeAdapter(), PLAIN, "s");
    for (const args of [["--settings", "x"], ["--", "--settings", "x"]]) {
      const r = await prepare({ spec: "s", adapter: claudeAdapter(), cwd: outsideDir(), args, resume: false, flags: {}, resolver: fakeResolver });
      expect(r).toEqual({ ok: false, reason: "blocked", details: ["--settings is set by the suit; use the suit's permissions or x-claude instead"] });
    }
  });

  it("-p prepares the headless entry point and keeps the prompt", async () => {
    syntheticClaudeHome({});
    fakeClaude();
    const r = ok(await preparedWith(claudeAdapter(), PLAIN, "s", { args: ["-p", "draft this"] }));
    expect(r.input.entryPoint).toBe("headless");
    expect(r.parsed.kept).toEqual(["-p", "draft this"]);
    expect(r.compiled.args).not.toContain("draft this");
  });
});
