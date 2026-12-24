/** `suit info <kind:name> [--json]`: one item's details. */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { InfoJson } from "../../src/commands/core/info.js";
import { libraryDir } from "../../src/core/home.js";
import { saveLibraryMcp } from "../../src/core/mcp-library.js";
import { writeNote } from "../../src/core/notes.js";
import { outsideDir, runCli, syntheticClaudeHome, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

useTempHome();

async function info(ref: string): Promise<InfoJson> {
  const r = await runCli(["info", ref, "--json"]);
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  return JSON.parse(r.stdout) as InfoJson;
}

/** Both outputs of `suit info`, to look for a leaked value. */
async function everything(ref: string): Promise<string> {
  const json = await runCli(["info", ref, "--json"]);
  const text = await runCli(["info", ref]);
  expect([json.code, text.code]).toEqual([0, 0]);
  return json.stdout + text.stdout;
}

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

describe("suit info", () => {
  it("a skill with files", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "g" });
    const main = "---\nname: alpha\ndescription: Does A\n---\n\nBody\n";
    writeLibraryFile("skills", "alpha", { "SKILL.md": main, "ref/a.txt": "abc" });
    writeNote("skills", "alpha", "mine\n");
    expect(await info("skills:alpha")).toEqual({
      state: "ok",
      kind: "skills",
      name: "alpha",
      where: "library",
      description: "Does A",
      path: expect.stringContaining("library/skills/alpha"),
      files: [{ path: "SKILL.md", size: main.length }, { path: "ref/a.txt", size: 3 }],
      moreFiles: 0,
      text: { path: "SKILL.md", content: "\nBody\n", truncated: false },
      suits: [],
      notes: "mine\n",
    });
    expect(await info("skills:gamma")).toMatchObject({ where: "available", text: { content: "g" }, notes: "" });
  });

  it("caps the file list and reads a single-file item", async () => {
    syntheticClaudeHome({});
    const names = ["SKILL.md", ...Array.from({ length: 501 }, (_, i) => `f${i}`)];
    writeLibraryFile("skills", "many", Object.fromEntries(names.map((f) => [f, "x"])));
    const many = await info("skills:many");
    expect([many.files.length, many.moreFiles]).toEqual([500, 2]);
    fs.mkdirSync(path.join(libraryDir(), "commands"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "commands", "go.md"), "---\ndescription: G\n---\nrun");
    expect(await info("commands:go")).toMatchObject({ description: "G", files: [{ path: "go.md" }], text: { path: "go.md", content: "run" } });
  });

  it("a server never shows env or header values", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("db", {
      transport: "stdio",
      command: "node",
      args: ["-e", "MODE=envv-arg", "-H", "X-Thing: head-arg", "--header=Cookie: head-eq"],
      env: { DB_PASS: "envv-own" },
      cwd: "/tmp/x",
    });
    saveLibraryMcp("web", { transport: "http", url: "https://h.test/mcp", headers: { Authorization: "Bearer head-own" } });
    expect((await info("mcp:db")).mcp).toEqual({
      transport: "stdio",
      command: "node",
      args: ["-e", "MODE=<redacted>", "-H", "X-Thing: <redacted>", "--header=Cookie: <redacted>"],
      cwd: "/tmp/x",
      envNames: ["DB_PASS"],
      headerNames: [],
      differsIn: [],
    });
    expect((await info("mcp:web")).mcp).toEqual({
      transport: "http",
      url: "https://h.test/mcp",
      envNames: [],
      headerNames: ["Authorization"],
      differsIn: [],
    });
    expect((await everything("mcp:db")) + (await everything("mcp:web"))).not.toMatch(/envv-|head-/);
  });

  it("a literal token in args and in the url query is redacted", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("a", {
      transport: "stdio",
      command: `run ${TOKEN}`,
      args: ["ok", TOKEN, "--api-key", "lit-key", "https://u@h.test/?sig=lit-sig#lit-frag"],
      env: {},
      cwd: `/x/${TOKEN}`,
    });
    saveLibraryMcp("b", { transport: "http", url: `https://h.test/?token=${TOKEN}`, headers: {} });
    saveLibraryMcp("c", { transport: "http", url: "https://lit-user@h.test/p?sig=lit-sig&q=${Q}#lit-frag", headers: {} });
    const all = (await everything("mcp:a")) + (await everything("mcp:b")) + (await everything("mcp:c"));
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("lit-");
    expect((await info("mcp:a")).mcp?.args).toEqual([
      "ok",
      "<redacted>",
      "--api-key",
      "<redacted>",
      "https://<redacted>@h.test/?sig=<redacted>#<redacted>",
    ]);
    expect((await info("mcp:c")).mcp?.url).toBe("https://<redacted>@h.test/p?sig=<redacted>&q=${Q}#<redacted>");
  });

  it("names suits that inherit it and from where", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "alpha", { "SKILL.md": "x" });
    writeSuit("base", "version: 2\nname: base\nskills: [alpha]\n");
    writeSuit("web", "version: 2\nname: web\nextends: [base]\n");
    writeSuit("own", "version: 2\nname: own\nskills: [Alpha]\n");
    writeSuit("orphan", "version: 2\nname: orphan\nextends: [gone]\n");
    writeSuit("broken", "version: 2\nname: [\n");
    expect((await info("skills:alpha")).suits).toEqual([{ name: "base" }, { name: "own" }, { name: "web", from: "base" }]);
  });

  it("lists suits whose copy differs", async () => {
    syntheticClaudeHome({});
    saveLibraryMcp("db", { transport: "stdio", command: "node", args: [], env: {} });
    writeSuit("same", "version: 2\nname: same\nmcp:\n  db: {command: node}\n");
    writeSuit("other", "version: 2\nname: other\nmcp:\n  db: {command: deno}\n");
    writeSuit("solo", "version: 2\nname: solo\nmcp:\n  only: {command: solo-cmd}\n");
    expect(await info("mcp:db")).toMatchObject({
      where: "library",
      suits: [{ name: "other" }, { name: "same" }],
      mcp: { command: "node", differsIn: ["other"] },
    });
    expect(await info("mcp:only")).toMatchObject({ where: "suits", files: [], mcp: { command: "solo-cmd", differsIn: [] } });
  });

  it("a binary or huge main file does not break it", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "big", { "SKILL.md": `---\ndescription: B\n---\n${"é".repeat(200_000)}` });
    writeLibraryFile("skills", "bin", { "SKILL.md": "a\u0000b" });
    const big = await info("skills:big");
    expect(big.description).toBe("B");
    expect(big.text?.truncated).toBe(true);
    expect(Buffer.byteLength(big.text!.content)).toBeLessThanOrEqual(256 * 1024);
    expect(big.text!.content).toMatch(/^é+$/);
    const bin = await info("skills:bin");
    expect(bin.text).toBeUndefined();
    expect(bin.files).toEqual([{ path: "SKILL.md", size: 3 }]);
  });

  it("never reads out of the item's folder", async () => {
    syntheticClaudeHome({});
    const outside = path.join(outsideDir(), "o");
    fs.writeFileSync(outside, "outside-text");
    const root = writeLibraryFile("skills", "leak", {});
    fs.symlinkSync(outside, path.join(root, "SKILL.md"));
    const r = await runCli(["info", "skills:leak", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ state: "error" });
    expect(r.stdout).not.toContain("outside-text");
  });

  it("refuses what is not there, a file name and a bad ref", async () => {
    syntheticClaudeHome({});
    fs.mkdirSync(path.join(libraryDir(), "commands"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "commands", "go.md"), "x");
    for (const ref of ["skills:nope", "commands:go.md", "mcp:nope", "nope"]) {
      const r = await runCli(["info", ref, "--json"]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toMatchObject({ state: "error" });
    }
  });
});
