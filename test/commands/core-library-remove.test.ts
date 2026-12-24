/** `suit library remove`. */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { libraryDir, strongsuitHome, suitsDir } from "../../src/core/home.js";
import { saveLibraryMcp } from "../../src/core/mcp-library.js";
import { readNote, writeNote } from "../../src/core/notes.js";
import { outsideDir, runCli, syntheticClaudeHome, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

useTempHome();

/** Writes `library/<rel>`; returns its path. */
function libraryFile(rel: string, body = "x"): string {
  const file = path.join(libraryDir(), rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}

/** A link at `library/<rel>` to `target`. */
function libraryLink(rel: string, target: string): string {
  const link = path.join(libraryDir(), rel);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link);
  return link;
}

const there = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

describe("suit library remove", () => {
  const server = { transport: "stdio" as const, command: "node", args: [], env: {} };
  const remove = (ref: string) => runCli(["library", "remove", ref, "--json"]);

  it("remove refuses while a suit has it", async () => {
    syntheticClaudeHome({});
    const root = writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    saveLibraryMcp("db", server);
    for (const s of ["one", "two"]) writeSuit(s, `version: 2\nname: ${s}\nskills: [a]\nmcp:\n  db: {command: node}\n`);
    for (const ref of ["skills:a", "mcp:db"]) {
      const r = await remove(ref);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: `${ref} is in these suits: one, two; remove it from them first` });
    }
    expect(fs.existsSync(root)).toBe(true);
    expect(fs.existsSync(path.join(libraryDir(), "mcp", "db.yaml"))).toBe(true);
  });

  it("removes a dir, a file and a server, and keeps the notes", async () => {
    syntheticClaudeHome({});
    const skill = writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    const rule = path.join(libraryDir(), "rules", "r.md");
    fs.mkdirSync(path.dirname(rule), { recursive: true });
    fs.writeFileSync(rule, "be nice");
    saveLibraryMcp("db", server);
    writeNote("skills", "a", "keep me");
    for (const ref of ["skills:a", "rules:r", "mcp:db"]) {
      const r = await remove(ref);
      expect(r.code).toBe(0);
      const [kind, name] = ref.split(":");
      expect(JSON.parse(r.stdout)).toEqual({ state: "ok", kind, name });
    }
    expect(fs.existsSync(skill)).toBe(false);
    expect(fs.existsSync(rule)).toBe(false);
    expect(fs.existsSync(path.join(libraryDir(), "mcp", "db.yaml"))).toBe(false);
    expect(readNote("skills", "a")).toBe("keep me");
  });

  it("remove of a linked skill leaves its target", async () => {
    syntheticClaudeHome({});
    const target = outsideDir();
    fs.writeFileSync(path.join(target, "SKILL.md"), "x");
    fs.mkdirSync(path.join(libraryDir(), "skills"), { recursive: true });
    const link = path.join(libraryDir(), "skills", "linked");
    fs.symlinkSync(target, link, "dir");
    expect((await remove("skills:linked")).code).toBe(0);
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(path.join(target, "SKILL.md"), "utf8")).toBe("x");
  });

  it("refuses when a suit fails to load, naming it", async () => {
    syntheticClaudeHome({});
    const root = writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    writeSuit("broken", "version: 2\nname: [\n");
    const r = await remove("skills:a");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ state: "error", message: expect.stringContaining("suit 'broken' can't be loaded") });
    expect(fs.existsSync(root)).toBe(true);

    fs.rmSync(path.join(suitsDir(), "broken"), { recursive: true });
    fs.symlinkSync(path.join(suitsDir(), "nowhere"), path.join(suitsDir(), "away"), "dir");
    const dangling = await remove("skills:a");
    expect(JSON.parse(dangling.stdout)).toMatchObject({ message: expect.stringContaining("suit 'away' can't be loaded") });
    expect(fs.existsSync(root)).toBe(true);
  });

  it("refuses what is not in the library and an unknown library command", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "x" });
    for (const ref of ["skills:gamma", "mcp:nope"]) {
      const r = await remove(ref);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: `${ref} is not in the library` });
    }
    const r = await runCli(["library", "delete", "skills:gamma"]);
    expect(r.code).toBe(2);
  });

  const refused = async (ref: string, text: string): Promise<void> => {
    const r = await remove(ref);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ state: "error", message: expect.stringContaining(text) });
  };

  it("does not take a file name for an item", async () => {
    syntheticClaudeHome({});
    const rule = libraryFile("commands/deploy.md");
    const stray = libraryFile("skills/README.md");
    const bare = libraryFile("rules/plain");
    writeSuit("web", "version: 2\nname: web\ncommands: [deploy]\n");
    for (const ref of ["commands:deploy.md", "skills:README.md", "rules:plain"]) await refused(ref, `${ref} is not in the library`);
    expect([rule, stray, bare].every(there)).toBe(true);
  });

  it("removes a folder named like a .md file", async () => {
    syntheticClaudeHome({});
    const dir = path.dirname(libraryFile("commands/x.md/x.md"));
    await refused("commands:x", "commands:x is not in the library");
    expect((await remove("commands:x.md")).code).toBe(0);
    expect(there(dir)).toBe(false);
  });

  it("removes a linked .md item as <name> only", async () => {
    syntheticClaudeHome({});
    const target = path.join(outsideDir(), "t.md");
    fs.writeFileSync(target, "x");
    const link = libraryLink("commands/deploy.md", target);
    await refused("commands:deploy.md", "not in the library");
    expect(there(link)).toBe(true);
    expect((await remove("commands:deploy")).code).toBe(0);
    expect(there(link)).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("x");
  });

  it("removes a dangling item link", async () => {
    syntheticClaudeHome({});
    const gone = path.join(outsideDir(), "gone");
    const skill = libraryLink("skills/away", gone);
    const command = libraryLink("commands/lost.md", `${gone}.md`);
    await refused("commands:lost.md", "not in the library");
    for (const ref of ["skills:away", "commands:lost"]) expect((await remove(ref)).code).toBe(0);
    expect(there(skill) || there(command)).toBe(false);
  });

  it("refuses a name that is both a folder and a .md file", async () => {
    syntheticClaudeHome({});
    const dir = path.dirname(libraryFile("agents/two/AGENT.md"));
    const file = libraryFile("agents/two.md");
    await refused("agents:two", "exists as both 'two' and 'two.md'");
    expect(there(dir) && there(file)).toBe(true);
  });

  it("matches a suit's name for the item ignoring case", async () => {
    syntheticClaudeHome({});
    const dir = writeLibraryFile("skills", "alpha", { "SKILL.md": "x" });
    writeSuit("web", "version: 2\nname: web\nskills: [Alpha]\n");
    await refused("skills:alpha", "skills:alpha is in these suits: web");
    expect(there(dir)).toBe(true);
  });

  it("refuses a linked library dir or kind folder", async () => {
    syntheticClaudeHome({});
    for (const [rel, ref, file] of [
      ["skills", "skills:a", "a/SKILL.md"],
      ["mcp", "mcp:db", "db.yaml"],
      ["", "rules:r", "rules/r.md"],
    ]) {
      fs.rmSync(libraryDir(), { recursive: true, force: true });
      const target = outsideDir();
      fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
      fs.writeFileSync(path.join(target, file), "command: node\n");
      const link = path.join(libraryDir(), rel);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target, link, "dir");
      await refused(ref, `is a link; delete ${ref} in its target yourself`);
      expect(there(path.join(target, file))).toBe(true);
    }
  });

  it("works in a linked strongsuit home", async () => {
    syntheticClaudeHome({});
    const link = path.join(outsideDir(), "home");
    fs.symlinkSync(strongsuitHome(), link, "dir");
    process.env.STRONGSUIT_HOME = link;
    const dir = writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    expect((await remove("skills:a")).code).toBe(0);
    expect(there(dir)).toBe(false);
  });

  it("refuses extra arguments", async () => {
    syntheticClaudeHome({});
    const a = writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    const b = writeLibraryFile("skills", "b", { "SKILL.md": "x" });
    const r = await runCli(["library", "remove", "skills:a", "skills:b", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: "remove one item at a time (extra: skills:b)" });
    expect(there(a) && there(b)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses when a suit folder can't be read", async () => {
    syntheticClaudeHome({});
    const dir = writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    const locked = path.dirname(writeSuit("locked", "version: 2\nname: locked\nskills: [a]\n"));
    fs.chmodSync(locked, 0o000);
    try {
      await refused("skills:a", "suit 'locked' can't be loaded");
    } finally {
      fs.chmodSync(locked, 0o700);
    }
    expect(there(dir)).toBe(true);
  });

  it("skips what is not a suit", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    fs.mkdirSync(path.join(suitsDir(), "empty"), { recursive: true });
    fs.writeFileSync(path.join(suitsDir(), "notes"), "x");
    expect((await remove("skills:a")).code).toBe(0);
  });
});
