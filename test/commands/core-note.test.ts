/** `suit note`, `suit describe`, `suit library remove`. */

import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { defaultResolver } from "../../src/core/deps/resolve.js";
import { libraryDir, strongsuitHome, suitsDir } from "../../src/core/home.js";
import { readLockV2 } from "../../src/core/lock.js";
import { saveLibraryMcp } from "../../src/core/mcp-library.js";
import { readNote, writeNote } from "../../src/core/notes.js";
import { reviewState } from "../../src/core/review/state.js";
import { loadSuitDoc } from "../../src/core/suits.js";
import {
  outsideDir,
  pendingBatchSuit,
  runCli,
  syntheticClaudeHome,
  useTempHome,
  writeLibraryFile,
  writeSuit,
} from "../core/helpers.js";

useTempHome();

/** `runCli` with `input` on stdin. */
async function piped(input: string | Buffer, argv: string[]): ReturnType<typeof runCli> {
  const spy = vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([Buffer.from(input)]) as never);
  try {
    return await runCli(argv);
  } finally {
    spy.mockRestore();
  }
}

const state = async (): Promise<string> => (await reviewState("s", readLockV2(), defaultResolver())).state;

async function reviewed(): Promise<void> {
  syntheticClaudeHome({});
  pendingBatchSuit("s");
  const r = await runCli(["review", "s"], { tty: true, answers: [true] });
  expect(r.code).toBe(0);
  expect(await state()).toBe("current");
}

const mode = (p: string): number => fs.statSync(p).mode & 0o777;

describe("suit note", () => {
  it("saves stdin for an item and prints it", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    const r = await piped("use it for drafts\nsecond line\n", ["note", "skills:a", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ state: "ok", kind: "skills", name: "a", notes: "use it for drafts\nsecond line\n" });
    expect(readNote("skills", "a")).toBe("use it for drafts\nsecond line\n");
    const file = path.join(strongsuitHome(), "notes", "skills", "a.md");
    if (process.platform !== "win32") {
      expect(mode(file)).toBe(0o600);
      expect(mode(path.dirname(file))).toBe(0o700);
      expect(mode(path.join(strongsuitHome(), "notes"))).toBe(0o700);
    }
    expect(fs.readdirSync(path.dirname(file))).toEqual(["a.md"]);
  });

  it("removes the note on empty input", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    writeNote("skills", "a", "old");
    const r = await piped("\n", ["note", "skills:a", "--json"]);
    expect(JSON.parse(r.stdout)).toMatchObject({ notes: "" });
    expect(fs.existsSync(path.join(strongsuitHome(), "notes", "skills", "a.md"))).toBe(false);
    expect(readNote("skills", "a")).toBe("");
  });

  it("takes a skill only in ~/.claude/skills and a server only in a suit", async () => {
    syntheticClaudeHome({ ".claude/skills/gamma/SKILL.md": "x" });
    writeSuit("web", "version: 2\nname: web\nmcp:\n  db: {command: node}\n");
    saveLibraryMcp("log", { transport: "stdio", command: "node", args: [], env: {} });
    for (const ref of ["skills:gamma", "mcp:db", "mcp:log"]) {
      const r = await piped("n", ["note", ref, "--json"]);
      expect(r.code).toBe(0);
    }
  });

  it("refuses an item that does not exist", async () => {
    syntheticClaudeHome({});
    for (const ref of ["skills:nope", "rules:nope", "mcp:nope", "skills:../x", "nope"]) {
      const r = await piped("secret text", ["note", ref, "--json"]);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toMatchObject({ state: "error" });
      expect(r.stdout + r.stderr).not.toContain("secret text");
    }
    expect(fs.existsSync(path.join(strongsuitHome(), "notes"))).toBe(false);
  });

  it("a note over 64 KiB is refused and the old one stays", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    expect((await piped("x".repeat(64 * 1024), ["note", "skills:a", "--json"])).code).toBe(0);
    writeNote("skills", "a", "old");
    const r = await piped("x".repeat(64 * 1024 + 1), ["note", "skills:a", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: "the input is over 64 KiB" });
    expect(readNote("skills", "a")).toBe("old");
  });

  it("refuses input that is not UTF-8", async () => {
    syntheticClaudeHome({});
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    writeNote("skills", "a", "old");
    const r = await piped(Buffer.from([0x61, 0xff, 0xfe]), ["note", "skills:a", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ state: "error", message: "the input is not UTF-8 text" });
    expect(readNote("skills", "a")).toBe("old");
  });

  it("a note does not make a suit need review", async () => {
    await reviewed();
    expect((await piped("why", ["note", "skills:a", "--json"])).code).toBe(0);
    expect((await piped("why", ["note", "mcp:one", "--json"])).code).toBe(0);
    expect(await state()).toBe("current");
  });
});

describe("suit describe", () => {
  it("saves one trimmed line and removes it when empty", async () => {
    syntheticClaudeHome({});
    writeSuit("web", "version: 2\nname: web\n");
    const r = await piped("  for the\r\nweb\nwork \n", ["describe", "web", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ state: "ok", suit: "web", description: "for the web work" });
    expect(loadSuitDoc("web").manifest.description).toBe("for the web work");
    const list = JSON.parse((await runCli(["list", "--json"])).stdout) as { suits: Record<string, unknown>[] };
    expect(list.suits[0].description).toBe("for the web work");

    const gone = await piped("\n", ["describe", "web", "--json"]);
    expect(JSON.parse(gone.stdout)).toEqual({ state: "ok", suit: "web", description: "" });
    expect(loadSuitDoc("web").manifest.description).toBeUndefined();
    const after = JSON.parse((await runCli(["list", "--json"])).stdout) as { suits: Record<string, unknown>[] };
    expect(after.suits[0]).not.toHaveProperty("description");
  });

  it("refuses over 2 KiB, an unknown suit and a read-only suit", async () => {
    syntheticClaudeHome({});
    const file = writeSuit("web", "version: 2\nname: web\ndescription: old\n");
    const big = await piped("x".repeat(2049), ["describe", "web", "--json"]);
    expect(JSON.parse(big.stdout)).toEqual({ state: "error", message: "the input is over 2 KiB" });
    expect(fs.readFileSync(file, "utf8")).toContain("description: old");

    const unknown = await piped("x", ["describe", "nope", "--json"]);
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout)).toMatchObject({ state: "error" });

    const v1 = writeSuit("old", "name: old\ncomponents:\n  skills: []\n");
    const before = fs.readFileSync(v1, "utf8");
    const r = await piped("new", ["describe", "old", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ state: "error", message: expect.stringContaining("read-only") });
    expect(fs.readFileSync(v1, "utf8")).toBe(before);
  });

  it("a description does not make a suit need review", async () => {
    await reviewed();
    expect((await piped("why it exists", ["describe", "s", "--json"])).code).toBe(0);
    expect(loadSuitDoc("s").manifest.description).toBe("why it exists");
    expect(await state()).toBe("current");
  });
});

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
});
