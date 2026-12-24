/** `suit rename`, `suit delete`, `suit new --json`. */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { libraryDir, suitsDir } from "../../src/core/home.js";
import * as sessions from "../../src/core/launch/sessions.js";
import * as lock from "../../src/core/lock.js";
import { originOf, readLockV2, recordLocalOrigin, recordRemoteOrigin } from "../../src/core/lock.js";
import { readLibraryMcp, saveLibraryMcp } from "../../src/core/mcp-library.js";
import { loadSuitDoc } from "../../src/core/suits.js";
import { outsideDir, runCli, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

vi.mock("../../src/core/launch/sessions.js", { spy: true });
vi.mock("../../src/core/lock.js", { spy: true });

useTempHome();

type Json = { state: string; suit?: string; from?: string; to?: string; message?: string };
const json = (s: string): Json => JSON.parse(s) as Json;
const lockOrigin = (n: string): string => originOf(readLockV2(), n);

describe("suit rename", () => {
  it("renames a suit and keeps its contents", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    writeSuit("old", "version: 2\nname: old\nskills: [a]\n");
    fs.writeFileSync(path.join(suitsDir(), "old", "notes.txt"), "keep");
    recordLocalOrigin("old", "suit new");
    const r = await runCli(["rename", "old", "new", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual({ state: "ok", from: "old", to: "new" });
    expect(fs.existsSync(path.join(suitsDir(), "old"))).toBe(false);
    expect(loadSuitDoc("new").manifest.skills).toEqual(["a"]);
    expect(loadSuitDoc("new").manifest.name).toBe("new");
    expect(fs.readFileSync(path.join(suitsDir(), "new", "notes.txt"), "utf8")).toBe("keep");
    expect(lockOrigin("new")).toBe("local");
    expect(lockOrigin("old")).toBe("unknown");
  });

  const stdio = (command: string) => ({ transport: "stdio" as const, command, args: [], env: {} });

  it("carries the suit's former MCP copies to the new name", async () => {
    saveLibraryMcp("db", stdio("lib"));
    saveLibraryMcp("db-from-web", stdio("older"));
    saveLibraryMcp("db-from-web-2", stdio("newer"));
    saveLibraryMcp("db-from-blog", stdio("someone-else"));
    saveLibraryMcp("db-from-website", stdio("theirs"));
    writeSuit("web", "version: 2\nname: web\n");
    expect((await runCli(["rename", "web", "blog", "--json"])).code).toBe(0);
    expect(readLibraryMcp("db-from-web")).toEqual(stdio("older"));
    expect(readLibraryMcp("db-from-blog")).toEqual(stdio("someone-else"));
    expect(readLibraryMcp("db-from-blog-2")).toEqual(stdio("older"));
    expect(readLibraryMcp("db-from-blog-3")).toEqual(stdio("newer"));
    expect(readLibraryMcp("db-from-blog-4")).toBeUndefined();
    const r = await runCli(["edit", "blog", "--add", "mcp:db", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).message).toContain("blog used other settings for db before: choose --copy db-from-blog");
  });

  it("rolls back when a former copy can't be read", async () => {
    saveLibraryMcp("db", stdio("lib"));
    const bad = path.join(libraryDir(), "mcp", "db-from-web.yaml");
    fs.writeFileSync(bad, "command: [oops\n");
    writeSuit("web", "version: 2\nname: web\n");
    const r = await runCli(["rename", "web", "blog", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).message).toContain(bad);
    expect(loadSuitDoc("web").name).toBe("web");
    expect(fs.existsSync(path.join(suitsDir(), "blog"))).toBe(false);
  });

  it("restores the files and keeps the first error when the sessions can't be put back", async () => {
    writeSuit("web", "version: 2\nname: web\n");
    vi.mocked(sessions.renameSuitInSessions).mockReturnValueOnce(() => {
      throw new Error("undo failed");
    });
    vi.mocked(lock.renameSuitLock).mockImplementationOnce(() => {
      throw new Error("lock failed");
    });
    const r = await runCli(["rename", "web", "blog", "--json"]);
    expect(json(r.stdout)).toEqual({ state: "error", message: "lock failed" });
    expect(loadSuitDoc("web").name).toBe("web");
    expect(fs.existsSync(path.join(suitsDir(), "blog"))).toBe(false);
  });

  it("keeps a remote origin and its source", async () => {
    writeSuit("old", "version: 2\nname: old\n");
    recordRemoteOrigin("old", "github.com/x/y", "main");
    expect((await runCli(["rename", "old", "new", "--json"])).code).toBe(0);
    const read = readLockV2();
    if (read.state !== "ok") throw new Error("lock");
    expect(read.lock.suits.new?.origin).toEqual({ kind: "remote", source: "github.com/x/y", ref: "main" });
    expect(read.lock.suits.old).toBeUndefined();
  });

  it("rename refuses when another suit extends it", async () => {
    writeSuit("base", "version: 2\nname: base\n");
    writeSuit("child", "version: 2\nname: child\nextends: [base]\n");
    const r = await runCli(["rename", "base", "root", "--json"]);
    expect(r.code).toBe(1);
    const j = json(r.stdout);
    expect(j.state).toBe("error");
    expect(j.message).toContain("child");
    expect(fs.existsSync(path.join(suitsDir(), "base"))).toBe(true);
  });

  it("ignores suits that fail to load when checking extends", async () => {
    writeSuit("base", "version: 2\nname: base\n");
    writeSuit("broken", "version: 2\nname: [oops\n");
    expect((await runCli(["rename", "base", "root", "--json"])).code).toBe(0);
  });

  it("rename refuses when the target exists", async () => {
    writeSuit("a", "version: 2\nname: a\n");
    writeSuit("b", "version: 2\nname: b\n");
    const r = await runCli(["rename", "a", "b", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).message).toContain("exists");
    expect(loadSuitDoc("a").name).toBe("a");
  });

  it("rename refuses an invalid new name and an unknown suit", async () => {
    writeSuit("a", "version: 2\nname: a\n");
    expect((await runCli(["rename", "a", "../x", "--json"])).code).toBe(1);
    const r = await runCli(["rename", "nope", "z", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).message).toContain("nope");
  });

  it("rename refuses a linked suit dir", async () => {
    const target = outsideDir();
    fs.writeFileSync(path.join(target, "suit.yaml"), "version: 2\nname: ext\n");
    fs.mkdirSync(suitsDir(), { recursive: true });
    fs.symlinkSync(target, path.join(suitsDir(), "ext"));
    const r = await runCli(["rename", "ext", "other", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).message).toContain("link");
    expect(fs.lstatSync(path.join(suitsDir(), "ext")).isSymbolicLink()).toBe(true);
  });

  it("prints a plain line without --json and an error on stderr", async () => {
    writeSuit("a", "version: 2\nname: a\n");
    const ok = await runCli(["rename", "a", "b"]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("renamed suit 'a' to 'b'");
    const bad = await runCli(["rename", "a", "c"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("a");
  });
});

describe("suit delete", () => {
  it("delete removes only the suit dir", async () => {
    const lib = writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    writeSuit("gone", "version: 2\nname: gone\nskills: [a]\n");
    recordLocalOrigin("gone", "suit new");
    const r = await runCli(["delete", "gone", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual({ state: "ok", suit: "gone", kept: [] });
    expect(fs.existsSync(path.join(suitsDir(), "gone"))).toBe(false);
    expect(fs.existsSync(path.join(lib, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(libraryDir())).toBe(true);
    expect(lockOrigin("gone")).toBe("unknown");
  });

  it("delete keeps every server", async () => {
    saveLibraryMcp("db", { transport: "stdio", command: "lib", args: [], env: {} });
    writeSuit("gone", "version: 2\nname: gone\nmcp:\n  db: {command: mine, env: {TOKEN: s3cret}}\n  web: {type: http, url: 'https://example.test'}\n");
    const before = loadSuitDoc("gone").manifest.mcp;
    const r = await runCli(["delete", "gone", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual({
      state: "ok",
      suit: "gone",
      kept: [
        { server: "db", as: "db-from-gone" },
        { server: "web", as: "web" },
      ],
    });
    expect(r.stdout).not.toContain("s3cret");
    expect(readLibraryMcp("db-from-gone")).toEqual(before.db);
    expect(readLibraryMcp("web")).toEqual(before.web);
    expect(fs.existsSync(path.join(suitsDir(), "gone"))).toBe(false);
  });

  it("delete refuses an unreadable suit.yaml", async () => {
    const file = writeSuit("broken", "version: 2\nname: [s3cret\n");
    const r = await runCli(["delete", "broken", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout)).toEqual({
      state: "error",
      message: "suit.yaml can't be read, so its MCP settings can't be kept; fix it or remove the folder yourself",
    });
    expect(fs.existsSync(file)).toBe(true);
  });

  it("lets the name be created again after a delete", async () => {
    expect((await runCli(["new", "again", "--json"])).code).toBe(0);
    expect((await runCli(["delete", "again", "--json"])).code).toBe(0);
    expect((await runCli(["new", "again", "--json"])).code).toBe(0);
  });

  it("delete refuses when extended", async () => {
    writeSuit("base", "version: 2\nname: base\n");
    writeSuit("kid", "version: 2\nname: kid\nextends: [base]\n");
    const r = await runCli(["delete", "base", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).message).toContain("kid");
    expect(fs.existsSync(path.join(suitsDir(), "base"))).toBe(true);
  });

  it("delete of an unknown suit errors", async () => {
    const r = await runCli(["delete", "nope", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout)).toEqual({ state: "error", message: expect.stringContaining("nope") });
  });

  it("delete refuses a linked suit dir and leaves its target", async () => {
    const target = outsideDir();
    fs.writeFileSync(path.join(target, "suit.yaml"), "version: 2\nname: ext\n");
    fs.mkdirSync(suitsDir(), { recursive: true });
    fs.symlinkSync(target, path.join(suitsDir(), "ext"));
    const r = await runCli(["delete", "ext", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).message).toContain("link");
    expect(fs.existsSync(path.join(target, "suit.yaml"))).toBe(true);
  });
});

describe("suit new --json", () => {
  it('new --json prints {state:"ok",suit}', async () => {
    const r = await runCli(["new", "fresh", "--json"]);
    expect(r.code).toBe(0);
    expect(json(r.stdout)).toEqual({ state: "ok", suit: "fresh" });
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(loadSuitDoc("fresh").name).toBe("fresh");
  });

  it("new --json errors as JSON with exit 1", async () => {
    writeSuit("dup", "version: 2\nname: dup\n");
    const r = await runCli(["new", "dup", "--json"]);
    expect(r.code).toBe(1);
    expect(json(r.stdout).state).toBe("error");
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
  });
});
