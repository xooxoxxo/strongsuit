import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PublishError, publishDir, setReadOnlyModes } from "../../src/core/publish.js";
import { useTempHome } from "./helpers.js";

const posix = process.platform !== "win32";
const mode = (p: string) => fs.lstatSync(p).mode & 0o777;

describe("shared publish helpers (plan D1)", () => {
  const home = useTempHome();

  function tree(name: string, body = "a"): string {
    const dir = path.join(home(), name);
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "f.txt"), body);
    fs.writeFileSync(path.join(dir, "sub", "run.sh"), "#!/bin/sh\n");
    fs.chmodSync(path.join(dir, "sub", "run.sh"), 0o750);
    fs.symlinkSync("f.txt", path.join(dir, "link"));
    return dir;
  }

  it("setReadOnlyModes makes files 0444 or 0555 and dirs 0555, links untouched", () => {
    const dir = tree("t");
    setReadOnlyModes(dir);
    expect(fs.lstatSync(path.join(dir, "link")).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(dir, "link"))).toBe("f.txt");
    if (!posix) return;
    expect(mode(path.join(dir, "f.txt"))).toBe(0o444);
    expect(mode(path.join(dir, "sub", "run.sh"))).toBe(0o555);
    expect(mode(path.join(dir, "sub"))).toBe(0o555);
    expect(mode(dir)).toBe(0o555);
  });

  it("publishDir renames the tmp dir into place, read-only", () => {
    const tmp = tree(".tmp-a");
    const dest = path.join(home(), "id1");
    expect(publishDir(tmp, dest, () => true)).toBe("published");
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.readFileSync(path.join(dest, "f.txt"), "utf8")).toBe("a");
    if (posix) expect(mode(dest)).toBe(0o555);
    if (posix) expect(mode(path.join(dest, "f.txt"))).toBe(0o444);
  });

  it("publishDir into another parent works (the root stays writable until the rename)", () => {
    const tmp = tree(".tmp-b");
    fs.mkdirSync(path.join(home(), "other"));
    const dest = path.join(home(), "other", "id");
    expect(publishDir(tmp, dest, () => true)).toBe("published");
    expect(fs.existsSync(path.join(dest, "sub", "run.sh"))).toBe(true);
  });

  it("an existing copy that verifies is reused and the tmp dir removed", () => {
    const dest = path.join(home(), "id");
    publishDir(tree(".tmp-1"), dest, () => true);
    const seen: string[] = [];
    const tmp = tree(".tmp-2");
    expect(publishDir(tmp, dest, (d) => (seen.push(d), true))).toBe("reused");
    expect(seen).toEqual([dest]);
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.readdirSync(home()).sort()).toEqual(["id"]);
  });

  it("an existing copy that doesn't verify is refused and left alone; the tmp dir is removed", () => {
    const dest = path.join(home(), "id");
    publishDir(tree(".tmp-1", "old"), dest, () => true);
    const tmp = tree(".tmp-2", "new");
    expect(() => publishDir(tmp, dest, () => false)).toThrow(PublishError);
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.readFileSync(path.join(dest, "f.txt"), "utf8")).toBe("old");
  });

  it("any other rename failure removes the tmp dir and throws", () => {
    const tmp = tree(".tmp-x");
    expect(() => publishDir(tmp, path.join(home(), "no", "such", "parent"), () => true)).toThrow();
    expect(fs.existsSync(tmp)).toBe(false);
  });
});
