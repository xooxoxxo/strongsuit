/** `suit library [--json]`: the library, ~/.claude skills and MCP names, as JSON. */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { libraryDir } from "../../src/core/home.js";
import { saveLibraryMcp } from "../../src/core/mcp-library.js";
import { runCli, syntheticClaudeHome, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

useTempHome();

async function library(): Promise<{ items: unknown[]; mcp: unknown[] }> {
  const r = await runCli(["library", "--json"]);
  expect(r.code).toBe(0);
  return JSON.parse(r.stdout) as { items: unknown[]; mcp: unknown[] };
}

describe("suit library", () => {
  it("lists library items of every kind with their suits", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "alpha", { "SKILL.md": "no frontmatter" });
    fs.mkdirSync(path.join(libraryDir(), "rules"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "rules", "beta.md"), "be nice");
    writeSuit("web", "version: 2\nname: web\nskills: [alpha]\n");
    const out = await library();
    expect(out.items).toEqual([
      { kind: "skills", name: "alpha", state: "library", suits: ["web"] },
      { kind: "rules", name: "beta", state: "library", suits: [] },
    ]);
  });

  it("marks skills only in ~/.claude/skills as available", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "---\ndescription: G\n---\n" });
    const out = await library();
    expect(out.items).toEqual([{ kind: "skills", name: "gamma", state: "available", description: "G", suits: [] }]);
  });

  it("lists mcp server names with their suits and never their settings", async () => {
    syntheticClaudeHome({});
    for (const s of ["a", "b"]) {
      writeSuit(s, `version: 2\nname: ${s}\nmcp:\n  stitch: {command: node, env: {TOKEN: s3cret-value}}\n`);
    }
    const out = await library();
    expect(out.mcp).toEqual([{ name: "stitch", suits: ["a", "b"], inLibrary: false, copies: [] }]);
    expect(JSON.stringify(out)).not.toContain("s3cret-value");
  });

  const stdio = { transport: "stdio" as const, command: "node", args: [], env: { TOKEN: "s3cret-value" } };

  it("library lists a server no suit uses", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("db", stdio);
    saveLibraryMcp("db-from-web", { ...stdio, command: "other" });
    saveLibraryMcp("data-from-api", stdio);
    saveLibraryMcp("log", stdio);
    saveLibraryMcp("log-from-web", { ...stdio, command: "other" });
    writeSuit("api", "version: 2\nname: api\nmcp:\n  log-from-web: {command: other}\n");
    fs.writeFileSync(path.join(libraryDir(), "mcp", "bad.yaml"), "command: [s3cret-value\n");
    const out = await library();
    expect(out.mcp).toEqual([
      { name: "bad", suits: [], inLibrary: true, copies: [], error: expect.stringContaining("invalid YAML") },
      { name: "data-from-api", suits: [], inLibrary: true, copies: [] },
      { name: "db", suits: [], inLibrary: true, copies: [{ name: "db-from-web", suit: "web" }] },
      { name: "log", suits: [], inLibrary: true, copies: [{ name: "log-from-web", suit: "web" }] },
      { name: "log-from-web", suits: ["api"], inLibrary: true, copies: [] },
    ]);
  });

  it("library never prints settings", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("db", stdio);
    saveLibraryMcp("db-from-web", { ...stdio, command: "secret-command" });
    for (const argv of [["library", "--json"], ["library"]]) {
      const r = await runCli(argv);
      expect(r.code).toBe(0);
      expect(r.stdout + r.stderr).not.toContain("s3cret-value");
      expect(r.stdout + r.stderr).not.toContain("secret-command");
      expect(r.stdout).toContain("db-from-web");
    }
  });

  it("works with no strongsuit home yet", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "---\ndescription: G\n---\n" });
    const r = await runCli(["library", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      items: [{ kind: "skills", name: "gamma", state: "available", description: "G", suits: [] }],
      mcp: [],
    });
  });
});
