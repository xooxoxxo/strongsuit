import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/core/hash.js";
import { libraryDir } from "../../src/core/home.js";
import { readComponent } from "../../src/core/library.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { TreeError, treeHash, walkTree } from "../../src/core/tree.js";
import { makeWritableRecursive, useTempHome, writeLibraryFile } from "./helpers.js";

const SKILL = "---\nname: s\ndescription: d\n---\n";

describe("complete-tree walk and library lookup (plan Task 10)", () => {
  const home = useTempHome();

  it.skipIf(process.platform === "win32")("records content hash and exec bit for every file", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": SKILL, "scripts/run.sh": "echo hi" });
    fs.chmodSync(path.join(root, "scripts/run.sh"), 0o755);
    const entries = walkTree(root);
    expect(entries.find((e) => e.path === "scripts/run.sh")).toMatchObject({
      type: "file",
      mode: "755",
      sha256: sha256Hex("echo hi"),
      size: 7,
    });
    expect(entries.find((e) => e.path === "SKILL.md")).toMatchObject({ type: "file", mode: "644", sha256: sha256Hex(SKILL) });
    expect(entries.find((e) => e.path === "scripts")).toEqual({ path: "scripts", type: "dir" });
  });

  it("with sizeOnly, records sizes without hashing and keeps the link rules", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "abc" });
    expect(walkTree(root, { sizeOnly: true })).toEqual([{ path: "SKILL.md", type: "file", mode: expect.any(String), size: 3 }]);
    fs.symlinkSync("missing.md", path.join(root, "gone"));
    expect(() => walkTree(root, { sizeOnly: true })).toThrow(/broken/);
  });

  it("stores POSIX paths, sorted, with absent optionals omitted", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "b/c/d.md": "y", "a.md": "z" });
    const entries = walkTree(root);
    expect(entries.map((e) => e.path)).toEqual(["SKILL.md", "a.md", "b", "b/c", "b/c/d.md"]);
    for (const e of entries) {
      expect(Object.values(e)).not.toContain(undefined);
      expect(e.path).not.toContain("\\");
    }
  });

  it("refuses an escaping link to a real host file, an absolute link, a loop and a broken link (Review Focus 1)", () => {
    const outside = path.join(home(), "sentinel.txt");
    fs.writeFileSync(outside, "secret");
    const cases = [
      ["esc", path.relative(path.join(libraryDir(), "skills", "s"), outside), /escapes/],
      ["abs", outside, /absolute/],
      ["loop", ".", /loop/],
      ["gone", "missing.md", /broken/],
    ] as const;
    for (const [name, target, why] of cases) {
      const root = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
      fs.symlinkSync(target, path.join(root, name));
      expect(() => walkTree(root)).toThrow(expect.objectContaining({ path: name }));
      expect(() => walkTree(root)).toThrow(TreeError);
      expect(() => walkTree(root)).toThrow(why);
      fs.rmSync(path.join(root, name));
    }
  });

  it("refuses a link loop between two inner links and a link to an ancestor directory", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "sub/a.md": "y" });
    fs.symlinkSync("..", path.join(root, "sub", "up"));
    expect(() => walkTree(root)).toThrow(expect.objectContaining({ path: "sub/up" }));
    fs.rmSync(path.join(root, "sub", "up"));
    fs.symlinkSync("p2", path.join(root, "p1"));
    fs.symlinkSync("p1", path.join(root, "p2"));
    expect(() => walkTree(root)).toThrow(expect.objectContaining({ path: "p1" }));
    expect(() => walkTree(root)).toThrow(/loop/);
  });

  it("refuses a link whose chain leaves the root through another link", () => {
    const outside = path.join(home(), "out");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "x.md"), "secret");
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "x.md": "inner" });
    fs.symlinkSync(outside, path.join(root, "z-ext"));
    fs.symlinkSync("z-ext/x.md", path.join(root, "a-hop"));
    // a-hop sorts first: its own text stays inside, but the chain leaves.
    expect(() => walkTree(root)).toThrow(expect.objectContaining({ path: "a-hop" }));
    expect(() => walkTree(root)).toThrow(/through another link/);
  });

  it("refuses a cycle across two directory links (both modes)", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "a/1.md": "1", "b/2.md": "2" });
    fs.symlinkSync("../b", path.join(root, "a", "x"));
    fs.symlinkSync("../a", path.join(root, "b", "y"));
    for (const opts of [{}, { recordExternalLinks: true }]) {
      expect(() => walkTree(root, opts)).toThrow(TreeError);
      expect(() => walkTree(root, opts)).toThrow(/cycle/);
      expect(() => walkTree(root, opts)).toThrow(expect.objectContaining({ path: expect.stringMatching(/^(a\/x|b\/y)$/) }));
    }
  });

  it("refuses a cycle across three directory links", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "a/1.md": "1", "b/2.md": "2", "c/3.md": "3" });
    fs.symlinkSync("../b", path.join(root, "a", "to-b"));
    fs.symlinkSync("../c", path.join(root, "b", "to-c"));
    fs.symlinkSync("../a", path.join(root, "c", "to-a"));
    expect(() => walkTree(root)).toThrow(/cycle/);
    expect(() => walkTree(root, { recordExternalLinks: true })).toThrow(TreeError);
    fs.rmSync(path.join(root, "c", "to-a"));
    expect(walkTree(root).filter((e) => e.type === "symlink").map((e) => e.path)).toEqual(["a/to-b", "b/to-c"]);
  });

  it("keeps directory links that share a target or reach a file link without a cycle", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "shared/f.md": "f", "p/1.md": "1", "q/2.md": "2" });
    fs.symlinkSync("../shared", path.join(root, "p", "s1"));
    fs.symlinkSync("../shared", path.join(root, "q", "s2"));
    fs.symlinkSync("f.md", path.join(root, "shared", "g.md"));
    fs.symlinkSync("shared", path.join(root, "t"));
    const links = walkTree(root).filter((e) => e.type === "symlink").map((e) => e.path);
    expect(links).toEqual(["p/s1", "q/s2", "shared/g.md", "t"]);
  });

  it("refuses a cycle through a directory whose name starts with '..' (both modes)", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "a/..d/1.md": "1", "b/2.md": "2" });
    fs.symlinkSync("../../b", path.join(root, "a", "..d", "x"));
    fs.symlinkSync("../a", path.join(root, "b", "y"));
    for (const opts of [{}, { recordExternalLinks: true }]) {
      expect(() => walkTree(root, opts)).toThrow(/cycle/);
    }
  });

  it("treats a '..'-prefixed name as inside the root", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "..x/f.md": "f" });
    fs.symlinkSync("..x/f.md", path.join(root, "ok.md"));
    expect(walkTree(root).find((e) => e.path === "ok.md")).toEqual({ path: "ok.md", type: "symlink", target: "..x/f.md" });
    fs.symlinkSync("..x/missing.md", path.join(root, "gone.md"));
    expect(() => walkTree(root, { recordExternalLinks: true })).toThrow(expect.objectContaining({ path: "gone.md" }));
    expect(() => walkTree(root, { recordExternalLinks: true })).toThrow(/broken/);
  });

  it.skipIf(process.platform === "win32")("refuses a special file", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    expect(() => walkTree(root)).toThrow(expect.objectContaining({ path: "pipe" }));
    expect(() => walkTree(root)).toThrow(/special/);
  });

  it.skipIf(process.platform === "win32")("a FIFO in a skill is refused, not waited on", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "swap.md": "y" });
    const swap = path.join(root, "swap.md");
    // Swap the file for a FIFO right after the walk's lstat sees a regular file.
    const realLstat = fs.lstatSync;
    let swapped = false;
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
      const st = realLstat(p, o);
      if (!swapped && path.basename(String(p)) === "swap.md") {
        swapped = true;
        fs.unlinkSync(p);
        execFileSync("mkfifo", [String(p)]);
      }
      return st;
    }) as typeof fs.lstatSync);
    // Safety writer: a blocking open would wait for it, so the test ends either way.
    const writer = spawn("sh", ["-c", 'sleep 10; printf z > "$0"', swap], { stdio: "ignore" });
    try {
      const started = Date.now();
      let err: unknown;
      try {
        walkTree(root);
      } catch (e) {
        err = e;
      }
      expect(Date.now() - started).toBeLessThan(2000);
      expect(err).toBeInstanceOf(TreeError);
      expect(err).toMatchObject({ path: "swap.md", message: expect.stringMatching(/not a regular file/) });
    } finally {
      spy.mockRestore();
      writer.kill("SIGKILL");
    }
  });

  it("keeps a safe inner link", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "a.md": "y", "d/e.md": "z" });
    fs.symlinkSync("a.md", path.join(root, "b.md"));
    fs.symlinkSync("../a.md", path.join(root, "d", "f.md"));
    fs.symlinkSync("d", path.join(root, "g"));
    const entries = walkTree(root);
    expect(entries.find((e) => e.path === "b.md")).toEqual({ path: "b.md", type: "symlink", target: "a.md" });
    expect(entries.find((e) => e.path === "d/f.md")).toEqual({ path: "d/f.md", type: "symlink", target: "../a.md" });
    expect(entries.find((e) => e.path === "g")).toEqual({ path: "g", type: "symlink", target: "d" });
    expect(entries.filter((e) => e.path.startsWith("g/"))).toEqual([]);
  });

  it("recordExternalLinks records absolute and escaping links without following them, and still refuses loops and broken links", () => {
    const outside = path.join(home(), "sentinel.txt");
    fs.writeFileSync(outside, "secret");
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    const esc = path.relative(root, outside);
    fs.symlinkSync(esc, path.join(root, "esc"));
    fs.symlinkSync(outside, path.join(root, "abs"));
    const entries = walkTree(root, { recordExternalLinks: true });
    expect(entries.find((e) => e.path === "esc")).toEqual({ path: "esc", type: "symlink", target: esc.split(path.sep).join("/") });
    expect(entries.find((e) => e.path === "abs")).toEqual({ path: "abs", type: "symlink", target: outside.split(path.sep).join("/") });
    expect(entries.some((e) => e.sha256 === sha256Hex("secret"))).toBe(false);
    expect(() => walkTree(root)).toThrow(TreeError);
    for (const [name, target] of [["loop", "."], ["gone", "missing.md"]] as const) {
      fs.symlinkSync(target, path.join(root, name));
      expect(() => walkTree(root, { recordExternalLinks: true })).toThrow(expect.objectContaining({ path: name }));
      fs.rmSync(path.join(root, name));
    }
  });

  it("names a single-file component by its logical name even through a link", () => {
    const ext = path.join(home(), "other-name.md");
    fs.writeFileSync(ext, "go");
    fs.mkdirSync(path.join(libraryDir(), "commands"), { recursive: true });
    fs.symlinkSync(ext, path.join(libraryDir(), "commands", "ship.md"));
    const c = readComponent("commands", "ship");
    expect(c.entries.map((e) => e.path)).toEqual(["ship.md"]);
    expect(c).toMatchObject({ kind: "commands", name: "ship", single: true, hash: treeHash(c.entries) });
    expect(c.entries[0]).toMatchObject({ type: "file", sha256: sha256Hex("go") });
    expect(() => readComponent("commands", "ship", { allowAdoptedRoot: false })).toThrow(TreeError);
  });

  it("refuses an adopted root when not allowed", () => {
    const ext = fs.mkdtempSync(path.join(os.tmpdir(), "ext-"));
    try {
      fs.writeFileSync(path.join(ext, "SKILL.md"), "x");
      fs.mkdirSync(path.join(libraryDir(), "skills"), { recursive: true });
      fs.symlinkSync(ext, path.join(libraryDir(), "skills", "e"));
      expect(readComponent("skills", "e").entries).toHaveLength(1);
      expect(() => readComponent("skills", "e", { allowAdoptedRoot: false })).toThrow(TreeError);
    } finally {
      makeWritableRecursive(ext);
      fs.rmSync(ext, { recursive: true, force: true });
    }
  });

  it("refuses a linked kind directory when adopted roots are not allowed", () => {
    const q = path.join(home(), "quarantine");
    const real = path.join(home(), "elsewhere");
    fs.mkdirSync(path.join(real, "s"), { recursive: true });
    fs.writeFileSync(path.join(real, "s", "SKILL.md"), "x");
    fs.mkdirSync(q);
    fs.symlinkSync(real, path.join(q, "skills"));
    expect(() => readComponent("skills", "s", { root: q, allowAdoptedRoot: false })).toThrow(TreeError);
  });

  it("reads from another root (staging quarantine)", () => {
    const q = path.join(home(), "quarantine");
    fs.mkdirSync(path.join(q, "skills", "s"), { recursive: true });
    fs.writeFileSync(path.join(q, "skills", "s", "SKILL.md"), SKILL);
    const c = readComponent("skills", "s", { root: q, allowAdoptedRoot: false });
    expect(c).toMatchObject({ kind: "skills", name: "s", single: false, root: fs.realpathSync(path.join(q, "skills", "s")) });
    expect(c.entries).toEqual([{ path: "SKILL.md", type: "file", mode: "644", sha256: sha256Hex(SKILL), size: SKILL.length }]);
    expect(() => readComponent("skills", "s")).toThrow(TreeError);
  });

  it("a skill needs SKILL.md", () => {
    writeLibraryFile("skills", "s", { "README.md": "x" });
    expect(() => readComponent("skills", "s")).toThrow(/SKILL\.md/);
    const ext = path.join(home(), "lone.md");
    fs.writeFileSync(ext, "x");
    fs.symlinkSync(ext, path.join(libraryDir(), "skills", "f.md"));
    expect(() => readComponent("skills", "f")).toThrow(TreeError);
  });

  it("finds directory and single-file forms, and refuses missing, ambiguous and invalid names", () => {
    writeLibraryFile("rules", "r", { "r.md": "rule", "notes.md": "n" });
    expect(readComponent("rules", "r")).toMatchObject({ single: false });
    fs.mkdirSync(path.join(libraryDir(), "agents"), { recursive: true });
    fs.writeFileSync(path.join(libraryDir(), "agents", "a.md"), "agent");
    expect(readComponent("agents", "a")).toMatchObject({ single: true, entries: [{ path: "a.md", type: "file" }] });
    expect(() => readComponent("agents", "nope")).toThrow(TreeError);
    writeLibraryFile("agents", "a", { "x.md": "y" });
    expect(() => readComponent("agents", "a")).toThrow(/both/);
    expect(() => readComponent("skills", "../x")).toThrow(ManifestError);
  });

  it.skipIf(process.platform === "win32")("tree hash covers helpers and exec bit", () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": SKILL, "scripts/run.sh": "echo hi" });
    const h0 = readComponent("skills", "s").hash;
    expect(treeHash(walkTree(root))).toBe(h0);
    fs.writeFileSync(path.join(root, "scripts/run.sh"), "echo bye");
    const h1 = readComponent("skills", "s").hash;
    expect(h1).not.toBe(h0);
    fs.chmodSync(path.join(root, "scripts/run.sh"), 0o755);
    const h2 = readComponent("skills", "s").hash;
    expect(h2).not.toBe(h1);
    fs.chmodSync(path.join(root, "scripts/run.sh"), 0o644);
    expect(readComponent("skills", "s").hash).toBe(h1);
    expect(treeHash([...walkTree(root)].reverse())).toBe(h1);
  });
});
