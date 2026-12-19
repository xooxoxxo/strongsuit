/** `suit edit <suit> --add/--remove`: item edits through the core. */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyEdit, cmdEdit, parseRef } from "../../src/commands/core/edit.js";
import { libraryDir, suitsDir, userHome } from "../../src/core/home.js";
import { loadSuitDoc, saveSuitV2 } from "../../src/core/suits.js";
import { outsideDir, runCli, syntheticClaudeHome, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

useTempHome();

const libSkill = (n: string): string => writeLibraryFile("skills", n, { "SKILL.md": "x" });
type Json = { state: string; suit?: string; added?: string[]; removed?: string[]; notes?: string[]; message?: string };

async function edit(argv: string[]): Promise<{ code: number; json: Json; stdout: string }> {
  const r = await runCli(["edit", ...argv, "--json"]);
  return { code: r.code, json: JSON.parse(r.stdout) as Json, stdout: r.stdout };
}

/** Runs `cmdEdit` with stdout captured; returns the exit code and the one JSON document. */
async function editDirect(
  suit: string,
  o: { add: string[]; remove: string[]; from?: string },
  afterImport: () => void,
): Promise<{ code: number; json: Json }> {
  const chunks: string[] = [];
  const realWrite = process.stdout.write;
  process.stdout.write = ((c: string) => (chunks.push(String(c)), true)) as typeof process.stdout.write;
  try {
    const code = await cmdEdit(suit, { ...o, json: true }, { afterImport });
    return { code, json: JSON.parse(chunks.join("")) as Json };
  } finally {
    process.stdout.write = realWrite;
  }
}

describe("suit edit", () => {
  it("adds and removes skills in one call", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    libSkill("b");
    writeSuit("s", "version: 2\nname: s\nskills: [a]\n");
    const r = await edit(["s", "--add", "skills:b", "--remove", "skills:a"]);
    expect(r.code).toBe(0);
    expect(r.json).toEqual({ state: "ok", suit: "s", added: ["skills:b"], removed: ["skills:a"], notes: [] });
    expect(loadSuitDoc("s").manifest.skills).toEqual(["b"]);
  });

  it("accepts repeated --add and --remove", async () => {
    syntheticClaudeHome({});
    for (const n of ["a", "b", "c"]) libSkill(n);
    writeSuit("s", "version: 2\nname: s\nskills: [a, b]\n");
    const r = await edit(["s", "--add", "skills:c", "--add", "skills:a", "--remove", "skills:b"]);
    expect(r.code).toBe(0);
    expect(r.json.added).toEqual(["skills:c"]);
    expect(r.json.removed).toEqual(["skills:b"]);
    expect(loadSuitDoc("s").manifest.skills).toEqual(["a", "c"]);
  });

  it("imports a skill that is only in ~/.claude/skills, then adds it", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "---\ndescription: G\n---\n" });
    writeSuit("s", "version: 2\nname: s\n");
    const r = await edit(["s", "--add", "skills:gamma"]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(libraryDir(), "skills", "gamma", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(userHome(), ".claude", "skills", "gamma", "SKILL.md"))).toBe(true);
    expect(loadSuitDoc("s").manifest.skills).toEqual(["gamma"]);
  });

  it("add of an inherited item is a no-op with a note", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    writeSuit("base", "version: 2\nname: base\nskills: [a]\n");
    const file = writeSuit("child", "version: 2\nname: child\nextends: [base]\n");
    const before = fs.readFileSync(file);
    const r = await edit(["child", "--add", "skills:a"]);
    expect(r.code).toBe(0);
    expect(r.json.added).toEqual([]);
    expect(r.json.notes).toContain("skills:a already in base");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("add of an item the suit already names leaves the file bytes alone", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    const file = writeSuit("s", "# keep me\nversion: 2\nname: s\nskills: [a]\n");
    const r = await edit(["s", "--add", "skills:a"]);
    expect(r.json.notes).toContain("skills:a already in s");
    expect(fs.readFileSync(file, "utf8")).toContain("# keep me");
  });

  it("remove of an inherited item names the parent", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    writeSuit("base", "version: 2\nname: base\nskills: [a]\n");
    writeSuit("child", "version: 2\nname: child\nextends: [base]\n");
    const r = await edit(["child", "--remove", "skills:a"]);
    expect(r.code).toBe(1);
    expect(r.json.state).toBe("error");
    expect(r.json.message).toContain("comes from base");
  });

  it("copies an mcp server from another suit and removes it again", async () => {
    syntheticClaudeHome({});
    writeSuit("a", "version: 2\nname: a\nmcp:\n  stitch: {command: node, env: {TOKEN: s3cret}}\n");
    writeSuit("b", "version: 2\nname: b\n");
    const r = await edit(["b", "--add", "mcp:stitch", "--from", "a"]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("s3cret");
    expect(loadSuitDoc("b").manifest.mcp).toEqual(loadSuitDoc("a").manifest.mcp);
    const r2 = await edit(["b", "--remove", "mcp:stitch"]);
    expect(r2.json.removed).toEqual(["mcp:stitch"]);
    expect(Object.keys(loadSuitDoc("b").manifest.mcp)).toEqual([]);
  });

  it("refuses an mcp add without --from or when the donor lacks the server", async () => {
    syntheticClaudeHome({});
    writeSuit("a", "version: 2\nname: a\n");
    writeSuit("b", "version: 2\nname: b\n");
    expect((await edit(["b", "--add", "mcp:stitch"])).code).toBe(1);
    const r = await edit(["b", "--add", "mcp:stitch", "--from", "a"]);
    expect(r.code).toBe(1);
    expect(r.json.state).toBe("error");
  });

  it("refuses a read-only suit", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    const target = path.join(outsideDir(), "old");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "suit.yaml"), "version: 2\nname: old\n");
    fs.mkdirSync(suitsDir(), { recursive: true });
    fs.symlinkSync(target, path.join(suitsDir(), "old"));
    const r = await edit(["old", "--add", "skills:a"]);
    expect(r.code).toBe(1);
    expect(r.json.message).toContain("read-only");
  });

  it("refuses an unknown item and writes nothing", async () => {
    syntheticClaudeHome({});
    const file = writeSuit("s", "version: 2\nname: s\n");
    const before = fs.readFileSync(file);
    const r = await edit(["s", "--add", "skills:nope"]);
    expect(r.code).toBe(1);
    expect(r.json.message).toContain("skills:nope");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("refuses when the file changed after it was read", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    libSkill("b");
    const file = writeSuit("s", "version: 2\nname: s\nskills: [a]\n");
    const doc = loadSuitDoc("s");
    const { manifest } = applyEdit(doc, { add: [parseRef("skills:b")], remove: [] }, new Map());
    fs.writeFileSync(file, "version: 2\nname: s\nskills: [a]\ndescription: someone else\n");
    expect(() => saveSuitV2(manifest, doc.rawHash)).toThrow(/changed/);

    fs.writeFileSync(file, "version: 2\nname: s\nskills: [a]\n");
    const r = await editDirect("s", { add: ["skills:b"], remove: [] }, () => fs.appendFileSync(file, "tags: [x]\n"));
    expect(r.code).toBe(1);
    expect(r.json.state).toBe("error");
    expect(r.json.message).toContain("changed");
  });

  it("import succeeds but save fails: the library keeps the skill, the suit is unchanged", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "x" });
    const file = writeSuit("s", "version: 2\nname: s\n");
    const raced = "version: 2\nname: s\ndescription: raced\n";
    const r = await editDirect("s", { add: ["skills:gamma"], remove: [] }, () => fs.writeFileSync(file, raced));
    expect(r.code).toBe(1);
    expect(r.json.state).toBe("error");
    expect(fs.existsSync(path.join(libraryDir(), "skills", "gamma", "SKILL.md"))).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(raced);
  });

  it("refuses with nothing to do and with the same ref added and removed", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    writeSuit("s", "version: 2\nname: s\nskills: [a]\n");
    expect((await edit(["s"])).code).toBe(1);
    expect((await edit(["s", "--add", "skills:a", "--remove", "skills:a"])).code).toBe(1);
  });

  it("text mode prints one line per change", async () => {
    syntheticClaudeHome({});
    libSkill("a");
    writeSuit("s", "version: 2\nname: s\n");
    const r = await runCli(["edit", "s", "--add", "skills:a"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("added skills:a");
  });
});

describe("parseRef", () => {
  it("accepts names checkName accepts", () => {
    expect(parseRef("skills:my.skill-2")).toEqual({ kind: "skills", name: "my.skill-2" });
    expect(parseRef("rules:a_b.c")).toEqual({ kind: "rules", name: "a_b.c" });
    expect(parseRef("mcp:stitch")).toEqual({ kind: "mcp", name: "stitch" });
  });

  it("throws on an unknown kind, an empty name or a name checkName refuses", () => {
    expect(() => parseRef("foo:x")).toThrow();
    expect(() => parseRef("skills:")).toThrow();
    expect(() => parseRef("skills")).toThrow();
    expect(() => parseRef("rules:ünïcode")).toThrow(); // checkName is ASCII-only
    expect(() => parseRef("skills:a:b")).toThrow(); // split on the first ':'; ':' is not a name char
  });
});
