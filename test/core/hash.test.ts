import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  cacheDir,
  depsDir,
  libraryDir,
  lockFilePath,
  snapshotsDir,
  stagingDir,
  strongsuitHome,
  suitsDir,
} from "../../src/core/home.js";
import { canonicalJson, digestOf, sha256Hex } from "../../src/core/hash.js";
import {
  enterTempHome,
  makeWritableRecursive,
  useTempHome,
  writeLibraryFile,
  writeSuit,
} from "./helpers.js";

describe("home", () => {
  const home = useTempHome();
  it("follows STRONGSUIT_HOME changes within one process", () => {
    expect(lockFilePath()).toBe(path.join(home(), "suit.lock"));
    process.env.STRONGSUIT_HOME = "/x/y";
    expect(suitsDir()).toBe(path.join(path.resolve("/x/y"), "suits"));
  });
  it("makes a relative STRONGSUIT_HOME absolute (I7)", () => {
    process.env.STRONGSUIT_HOME = path.join("rel", "home");
    delete process.env.STRONGSUIT_CACHE;
    expect(strongsuitHome()).toBe(path.resolve("rel", "home"));
    expect(path.isAbsolute(cacheDir())).toBe(true);
    expect(cacheDir()).toBe(path.join(path.resolve("rel", "home"), "cache", "artifacts"));
  });
  it("defaults to ~/.strongsuit", () => {
    delete process.env.STRONGSUIT_HOME;
    expect(strongsuitHome()).toBe(path.join(os.homedir(), ".strongsuit"));
  });
  it("puts every store under the home", () => {
    const h = home();
    expect(strongsuitHome()).toBe(h);
    expect(libraryDir()).toBe(path.join(h, "library"));
    expect(stagingDir()).toBe(path.join(h, "staging"));
    expect(snapshotsDir()).toBe(path.join(h, "snapshots"));
    expect(cacheDir()).toBe(path.join(h, "cache", "artifacts"));
    expect(depsDir()).toBe(path.join(h, "cache", "deps"));
  });
});

describe("test helpers", () => {
  it("useTempHome restores the previous value", () => {
    const saved = process.env.STRONGSUIT_HOME;
    try {
      process.env.STRONGSUIT_HOME = "prev";
      const outer = enterTempHome();
      expect(process.env.STRONGSUIT_HOME).toBe(outer.dir);
      expect(fs.statSync(outer.dir).isDirectory()).toBe(true);
      const inner = enterTempHome();
      expect(inner.dir).not.toBe(outer.dir);
      expect(process.env.STRONGSUIT_HOME).toBe(inner.dir);
      inner.restore();
      expect(process.env.STRONGSUIT_HOME).toBe(outer.dir);
      expect(fs.existsSync(inner.dir)).toBe(false);
      outer.restore();
      expect(process.env.STRONGSUIT_HOME).toBe("prev");
      expect(fs.existsSync(outer.dir)).toBe(false);
    } finally {
      process.env.STRONGSUIT_HOME = saved;
    }
  });

  it("enterTempHome removes a home that contains read-only entries", () => {
    const saved = process.env.STRONGSUIT_HOME;
    const t = enterTempHome();
    const sub = path.join(t.dir, "ro");
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, "f"), "x");
    fs.chmodSync(path.join(sub, "f"), 0o444);
    fs.chmodSync(sub, 0o555);
    t.restore();
    expect(fs.existsSync(t.dir)).toBe(false);
    expect(process.env.STRONGSUIT_HOME).toBe(saved);
  });

  it.skipIf(process.platform === "win32")("makeWritableRecursive adds the owner write bit", () => {
    const t = enterTempHome();
    try {
      const sub = path.join(t.dir, "a", "b");
      fs.mkdirSync(sub, { recursive: true });
      const file = path.join(sub, "f");
      fs.writeFileSync(file, "x");
      fs.chmodSync(file, 0o444);
      fs.chmodSync(sub, 0o555);
      fs.chmodSync(path.dirname(sub), 0o555);
      makeWritableRecursive(t.dir);
      expect(fs.statSync(file).mode & 0o200).toBe(0o200);
      expect(fs.statSync(sub).mode & 0o200).toBe(0o200);
      expect(fs.statSync(path.dirname(sub)).mode & 0o200).toBe(0o200);
      expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    } finally {
      t.restore();
    }
  });

  describe("writers", () => {
    const home = useTempHome();
    it("writeSuit writes suits/<name>/suit.yaml", () => {
      const p = writeSuit("s1", "version: 2\nname: s1\n");
      expect(p).toBe(path.join(home(), "suits", "s1", "suit.yaml"));
      expect(fs.readFileSync(p, "utf8")).toBe("version: 2\nname: s1\n");
    });
    it("writeLibraryFile writes library/<kind>/<name>/… and returns the root", () => {
      const root = writeLibraryFile("skills", "sk", { "SKILL.md": "# sk\n", "sub/x.txt": "x" });
      expect(root).toBe(path.join(home(), "library", "skills", "sk"));
      expect(fs.readFileSync(path.join(root, "SKILL.md"), "utf8")).toBe("# sk\n");
      expect(fs.readFileSync(path.join(root, "sub", "x.txt"), "utf8")).toBe("x");
    });
  });
});

describe("canonicalJson", () => {
  it("sorts keys at every depth", () =>
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 0 }], c: 3 } })).toBe('{"a":{"c":3,"d":[2,{"y":0,"z":1}]},"b":1}'));
  it("rejects undefined, functions, NaN", () => {
    for (const v of [{ a: undefined }, [() => 1], { n: NaN }]) expect(() => canonicalJson(v)).toThrow(TypeError);
  });
  it("rejects undefined in arrays, infinities and cycles", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    // eslint-disable-next-line no-sparse-arrays
    for (const v of [[undefined], [, 1], [,], Infinity, { n: -Infinity }, undefined, cyc]) expect(() => canonicalJson(v)).toThrow(TypeError);
  });
  it("encodes scalars like JSON and allows a shared non-cyclic reference", () => {
    const shared = { k: "v" };
    expect(canonicalJson([null, true, "a\"b", 1.5, shared, shared])).toBe('[null,true,"a\\"b",1.5,{"k":"v"},{"k":"v"}]');
  });
});

describe("digests", () => {
  it("sha256Hex hashes strings and buffers alike", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(Buffer.from("abc"))).toBe(sha256Hex("abc"));
  });
  it("digestOf is the sha256 of the canonical JSON, independent of key order", () => {
    expect(digestOf({ b: 1, a: 2 })).toBe(createHash("sha256").update('{"a":2,"b":1}').digest("hex"));
    expect(digestOf({ a: 2, b: 1 })).toBe(digestOf({ b: 1, a: 2 }));
  });
});
