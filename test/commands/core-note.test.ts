/** `suit note`, `suit describe`. */

import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { defaultResolver } from "../../src/core/deps/resolve.js";
import { libraryDir, strongsuitHome } from "../../src/core/home.js";
import { readLockV2 } from "../../src/core/lock.js";
import { saveLibraryMcp } from "../../src/core/mcp-library.js";
import { readNote, writeNote } from "../../src/core/notes.js";
import { reviewState } from "../../src/core/review/state.js";
import { loadSuitDoc } from "../../src/core/suits.js";
import {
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
