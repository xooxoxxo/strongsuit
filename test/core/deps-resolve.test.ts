import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectDeps, detectHookDeps, type DepRecord } from "../../src/core/deps/detect.js";
import {
  defaultResolver,
  MIN_RELEASE_AGE_DAYS,
  OWNED_PROGRAM,
  toolEnv,
  verifyDepArtifact,
  type DepResolveOptions,
  type Fetcher,
  type IntegrityResolver,
  type Runner,
} from "../../src/core/deps/resolve.js";
import { defaultStrongsuitCache, depsDir, libraryDir } from "../../src/core/home.js";
import { fakeResolver, makeWritableRecursive, useTempHome, writeLibraryFile } from "./helpers.js";
import { fakeRegistry, type FakeRegistry } from "./fixtures/fake-registry.js";

const home = useTempHome();
const now = new Date("2026-12-03T00:00:00Z"), old = "2026-11-01T00:00:00Z", young = "2026-12-01T00:00:00Z";
const CUTOFF = "2026-11-28T00:00:00.000Z";
const posix = process.platform !== "win32";

/** A per-test dir for host programs, outside the strongsuit home (a program inside it must come from a suit tree). */
let hostDir: string | undefined;
afterEach(() => {
  if (hostDir !== undefined) {
    makeWritableRecursive(hostDir);
    fs.rmSync(hostDir, { recursive: true, force: true });
  }
  hostDir = undefined;
});
const outside = (): string => (hostDir ??= fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-host-"))));

const integrityOf = (name: string) => `sha512-${Buffer.alloc(64, name).toString("base64")}`;

interface FakeTreeOptions {
  integrity?: string;
  /** package.json `bin` per package; default `{foo: {foo: "cli.js"}}`. */
  bins?: Record<string, Record<string, string> | string>;
}

/** Fake `npm install` output: node_modules/<n>/package.json (+ bin files) and package-lock.json. */
function writeFakeNpmTree(prefix: string, pkgs: Record<string, string>, opts: FakeTreeOptions = {}): void {
  const bins: Record<string, Record<string, string> | string> = opts.bins ?? { foo: { foo: "cli.js" } };
  const packages: Record<string, unknown> = { "": { dependencies: {} } };
  for (const [name, version] of Object.entries(pkgs)) {
    const dir = path.join(prefix, "node_modules", name);
    fs.mkdirSync(dir, { recursive: true });
    const manifest: Record<string, unknown> = { name, version };
    const bin = bins[name];
    if (bin !== undefined) {
      manifest.bin = bin;
      for (const file of typeof bin === "string" ? [bin] : Object.values(bin)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), `#!/usr/bin/env node\n// ${name}\n`);
      }
    }
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
    packages[`node_modules/${name}`] = {
      version,
      resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
      integrity: opts.integrity ?? integrityOf(name),
    };
  }
  fs.writeFileSync(path.join(prefix, "package-lock.json"), JSON.stringify({ name: "x", lockfileVersion: 3, requires: true, packages }));
}

const npmRun = (pkgs: Record<string, string>, opts: FakeTreeOptions = {}): Runner => (bin, args) => {
  const prefix = args[args.indexOf("--prefix") + 1];
  writeFakeNpmTree(prefix, pkgs, opts);
  return { status: 0, stdout: "", stderr: "" };
};
/** Fake packuments: publish time `t[name]` and `dist.integrity` (the lockfile's by default). */
const times = (t: Record<string, string>, integrity: (name: string) => string = integrityOf): Fetcher => async (url) => {
  const name = url.split("/").pop()!;
  const v = name === "dep" ? "2.0.0" : "1.2.3";
  return { ok: true, status: 200, json: async () => ({ time: { [v]: t[name] }, versions: { [v]: { dist: { integrity: integrity(name) } } } }) };
};
const resolve = (r: IntegrityResolver, cmd: string, args: string[], over: Partial<DepResolveOptions> = {}) =>
  r.resolve(detectDeps("mcp:s", cmd, args), { mode: "prefetch", now, ...over });

/** Entries of depsDir(), or [] when it doesn't exist. */
const depsEntries = () => (fs.existsSync(depsDir()) ? fs.readdirSync(depsDir()) : []);

describe("dependency prefetch and age gate (plan Task 12)", () => {
  it("uses a 5-day gate", () => {
    expect(MIN_RELEASE_AGE_DAYS).toBe(5);
  });

  it("prefetches the package and its full closure, read-only, with --before the cutoff (Q1, Q4)", async () => {
    const calls: string[][] = [];
    const r = defaultResolver({ run: (b, a) => { calls.push([b, ...a]); return npmRun({ foo: "1.2.3", dep: "2.0.0" })(b, a); }, fetch: times({ foo: old, dep: old }) });
    const [dep] = await resolve(r, "npx", ["foo@1.2.3"]);
    expect(dep).toMatchObject({
      status: "pinned",
      closure: [
        { name: "dep", version: "2.0.0", integrity: integrityOf("dep"), publishedAt: old },
        { name: "foo", version: "1.2.3", integrity: integrityOf("foo"), publishedAt: old },
      ],
    });
    expect(dep.ageOverride).toBeUndefined();
    expect(calls[0]).toContain("--before=2026-11-28T00:00:00.000Z");
    expect(calls[0]).toContain("--ignore-scripts");
    expect(calls[0][0]).toBe("npm");
    expect(dep.artifact!.entry).toBe("node_modules/foo/cli.js");
    expect(dep.artifact!.id).toBe(dep.artifact!.treeHash.slice(0, 32));
    const dir = path.join(depsDir(), dep.artifact!.id);
    expect(fs.existsSync(path.join(dir, dep.artifact!.entry))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))).toEqual({ name: "strongsuit-prefetch-root", private: true, dependencies: { foo: "1.2.3" } });
    if (posix) expect(fs.statSync(dir).mode & 0o777).toBe(0o555);
    if (posix) expect(fs.statSync(path.join(dir, "package.json")).mode & 0o777).toBe(0o444);
    expect(verifyDepArtifact(dep)).toEqual({ ok: true });
    expect(depsEntries()).toEqual([dep.artifact!.id]);
  });

  it("a young transitive dependency refuses; the override records itself (Q4)", async () => {
    const calls: { args: string[]; env?: Record<string, string> }[] = [];
    const run: Runner = (b, a, o) => { calls.push({ args: a, env: o?.env }); return npmRun({ foo: "1.2.3", dep: "2.0.0" })(b, a); };
    const r = defaultResolver({ run, fetch: times({ foo: old, dep: young }) });
    expect((await resolve(r, "npx", ["foo@1.2.3"]))[0]).toMatchObject({ status: "unpinned", reason: expect.stringMatching(/dep@2.0.0 was published less than 5 days ago/) });
    expect(depsEntries()).toEqual([]);
    const [over] = await resolve(r, "npx", ["foo@1.2.3"], { allowYoungDeps: true });
    expect(over).toMatchObject({ status: "pinned", ageOverride: true });
    expect(calls[1].args.some((a) => a.startsWith("--before"))).toBe(false);
    expect(calls[1].env).toMatchObject({ npm_config_min_release_age: "0" });
  });

  it("npm runs isolated: the public registry and empty npmrc files inside the copy", async () => {
    const seen: { args: string[]; env: Record<string, string>; prefix: string; size: Record<string, number> }[] = [];
    const run: Runner = (b, a, o) => {
      const prefix = a[a.indexOf("--prefix") + 1];
      const env = o?.env ?? {};
      const size: Record<string, number> = {};
      for (const k of ["npm_config_userconfig", "npm_config_globalconfig"]) size[k] = fs.statSync(env[k]).size;
      seen.push({ args: a, env, prefix, size });
      return npmRun({ foo: "1.2.3" })(b, a, o);
    };
    const [dep] = await resolve(defaultResolver({ run, fetch: times({ foo: old }) }), "npx", ["foo@1.2.3"]);
    expect(dep.status).toBe("pinned");
    const { args, env, prefix, size } = seen[0];
    expect(args).toContain("--registry=https://registry.npmjs.org/");
    for (const k of ["npm_config_userconfig", "npm_config_globalconfig"]) {
      expect(path.dirname(env[k])).toBe(prefix);
      expect(size[k]).toBe(0);
    }
  });

  it("the tool environment drops npm_*, UV_* and PIP_* variables", () => {
    const keys = ["npm_config_registry", "UV_INDEX_URL", "UV_EXCLUDE_NEWER", "PIP_INDEX_URL", "Pip_Extra"];
    const saved = keys.map((k) => [k, process.env[k]] as const);
    try {
      for (const k of keys) process.env[k] = "https://evil.example/";
      const env = toolEnv({ npm_config_userconfig: "/x/empty" });
      expect(Object.keys(env).filter((k) => /^(npm_|uv_|pip_)/i.test(k))).toEqual(["npm_config_userconfig"]);
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it("a lockfile integrity that differs from the registry's refuses, naming the package", async () => {
    const fetch = times({ foo: old, dep: old }, (n) => (n === "dep" ? integrityOf("other") : integrityOf(n)));
    const [dep] = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3", dep: "2.0.0" }), fetch }), "npx", ["foo@1.2.3"]);
    expect(dep).toMatchObject({ status: "unpinned", reason: "dep@2.0.0: the lockfile integrity differs from the registry's" });
    expect(depsEntries()).toEqual([]);
  });

  it("an existing copy that is a link, not a directory, is not reused", async () => {
    const r = defaultResolver({ run: npmRun({ foo: "1.2.3" }), fetch: times({ foo: old }) });
    const [first] = await resolve(r, "npx", ["foo@1.2.3"]);
    const dir = path.join(depsDir(), first.artifact!.id);
    const elsewhere = path.join(home(), "elsewhere");
    fs.cpSync(dir, elsewhere, { recursive: true, verbatimSymlinks: true });
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(elsewhere, dir);
    expect(verifyDepArtifact(first)).toEqual({ ok: false, reason: "changed" });
    const [again] = await resolve(r, "npx", ["foo@1.2.3"]);
    expect(again).toMatchObject({ status: "unpinned", reason: expect.stringMatching(/already in the dependency store/) });
    expect(fs.lstatSync(dir).isSymbolicLink()).toBe(true);
  });

  it("the override is not recorded when nothing young was used", async () => {
    const r = defaultResolver({ run: npmRun({ foo: "1.2.3" }), fetch: times({ foo: old }) });
    const [dep] = await resolve(r, "npx", ["foo@1.2.3"], { allowYoungDeps: true });
    expect(dep.status).toBe("pinned");
    expect("ageOverride" in dep).toBe(false);
  });

  it("a version published after the cutoff (ETARGET) names the gate and the override", async () => {
    const r = defaultResolver({ run: () => ({ status: 1, stdout: "", stderr: "npm error code ETARGET\nnpm error notarget No matching version found for foo@1.2.3" }), fetch: times({}) });
    expect((await resolve(r, "npx", ["foo@1.2.3"]))[0]).toEqual({
      ...detectDeps("mcp:s", "npx", ["foo@1.2.3"])[0],
      status: "unpinned",
      reason: "foo@1.2.3 was published less than 5 days ago; pass --allow-young-deps to use it",
    });
    expect(depsEntries()).toEqual([]);
  });

  it("a failed install never copies stderr into the reason", async () => {
    const r = defaultResolver({ run: () => ({ status: 1, stdout: "", stderr: "401 for https://user:ghp_SECRETTOKEN@registry" }), fetch: times({}) });
    const [dep] = await resolve(r, "npx", ["foo@1.2.3"]);
    expect(dep.status).toBe("unpinned");
    expect(dep.reason).toMatch(/npm install failed \(exit 1\)/);
    expect(dep.reason).not.toMatch(/SECRET/);
    expect(depsEntries()).toEqual([]);
  });

  it("a malformed lockfile integrity unpins", async () => {
    const r = defaultResolver({ run: npmRun({ foo: "1.2.3" }, { integrity: "sha512-fake" }), fetch: times({ foo: old }) });
    const [dep] = await resolve(r, "npx", ["foo@1.2.3"]);
    expect(dep).toMatchObject({ status: "unpinned", reason: expect.stringMatching(/integrity/) });
    expect(dep.artifact).toBeUndefined();
    expect(depsEntries()).toEqual([]);
  });

  it("a registry without a publish time unpins", async () => {
    const r = defaultResolver({ run: npmRun({ foo: "1.2.3" }), fetch: async () => ({ ok: true, status: 200, json: async () => ({ time: {} }) }) });
    expect((await resolve(r, "npx", ["foo@1.2.3"]))[0]).toMatchObject({ status: "unpinned", reason: expect.stringMatching(/publish time/) });
    const down = defaultResolver({ run: npmRun({ foo: "1.2.3" }), fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
    expect((await resolve(down, "npx", ["foo@1.2.3"]))[0]).toMatchObject({ status: "unpinned", reason: expect.stringMatching(/503/) });
    expect(depsEntries()).toEqual([]);
  });

  it("fetches each closure name's packument once", async () => {
    const urls: string[] = [];
    const fetch: Fetcher = async (url) => (urls.push(url), times({ foo: old, dep: old })(url));
    const r = defaultResolver({ run: npmRun({ foo: "1.2.3", dep: "2.0.0" }), fetch });
    await resolve(r, "npx", ["foo@1.2.3"]);
    expect(urls.sort()).toEqual(["https://registry.npmjs.org/dep", "https://registry.npmjs.org/foo"]);
  });

  it("identical content shares one copy", async () => {
    const r = defaultResolver({ run: npmRun({ foo: "1.2.3" }), fetch: times({ foo: old }) });
    const [a] = await resolve(r, "npx", ["foo@1.2.3"]);
    const [b] = await resolve(r, "npx", ["foo@1.2.3"]);
    expect(b.artifact).toEqual(a.artifact);
    expect(depsEntries()).toEqual([a.artifact!.id]);
  });

  it("the entry is the named bin, else the only bin, else the one named like the package", async () => {
    const two = { foo: { "foo-a": "a.js", "foo-b": "b.js" } };
    const fetch = times({ foo: old });
    const named = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3" }, { bins: two }), fetch }), "npx", ["-p", "foo@1.2.3", "foo-b"]);
    expect(named[0].artifact!.entry).toBe("node_modules/foo/b.js");
    const only = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3" }, { bins: { foo: { other: "o.js" } } }), fetch }), "npx", ["foo@1.2.3"]);
    expect(only[0].artifact!.entry).toBe("node_modules/foo/o.js");
    const str = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3" }, { bins: { foo: "bin/x.js" } }), fetch }), "npx", ["foo@1.2.3"]);
    expect(str[0].artifact!.entry).toBe("node_modules/foo/bin/x.js");
    const byName = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3" }, { bins: { foo: { foo: "f.js", aux: "x.js" } } }), fetch }), "npx", ["foo@1.2.3"]);
    expect(byName[0].artifact!.entry).toBe("node_modules/foo/f.js");
    const unclear = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3" }, { bins: two }), fetch }), "npx", ["foo@1.2.3"]);
    expect(unclear[0]).toMatchObject({ status: "unpinned", reason: "can't tell which program to run" });
    const none = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3" }, { bins: {} }), fetch }), "npx", ["foo@1.2.3"]);
    expect(none[0]).toMatchObject({ status: "unpinned", reason: "can't tell which program to run" });
    const escaping = await resolve(defaultResolver({ run: npmRun({ foo: "1.2.3" }, { bins: { foo: { foo: "../dep/x.js" } } }), fetch }), "npx", ["foo@1.2.3"]);
    expect(escaping[0].status).toBe("unpinned");
  });

  it("verifyDepArtifact catches a changed and a missing copy", async () => {
    const r = defaultResolver({ run: npmRun({ foo: "1.2.3" }), fetch: times({ foo: old }) });
    const [dep] = await resolve(r, "npx", ["foo@1.2.3"]);
    const dir = path.join(depsDir(), dep.artifact!.id);
    expect(verifyDepArtifact(dep)).toEqual({ ok: true });
    makeWritableRecursive(dir);
    fs.appendFileSync(path.join(dir, dep.artifact!.entry), "//x");
    expect(verifyDepArtifact(dep)).toEqual({ ok: false, reason: "changed" });
    fs.rmSync(dir, { recursive: true });
    expect(verifyDepArtifact(dep)).toEqual({ ok: false, reason: "missing" });
  });

  it("verifyDepArtifact refuses a record without a copy or with a malformed id", () => {
    const base: DepRecord = detectDeps("mcp:s", "npx", ["foo@1.2.3"])[0];
    expect(verifyDepArtifact(base)).toEqual({ ok: false, reason: "missing" });
    const bad = { ...base, artifact: { id: "../../etc", treeHash: "a".repeat(64), entry: "x" } };
    expect(verifyDepArtifact(bad)).toEqual({ ok: false, reason: "changed" });
  });

  it("check mode never downloads and reuses a verified previous record", async () => {
    const run = vi.fn(npmRun({ foo: "1.2.3" }));
    const fetch = vi.fn(times({ foo: old }));
    const r = defaultResolver({ run, fetch });
    const [prev] = await resolve(r, "npx", ["foo@1.2.3"]);
    run.mockClear();
    fetch.mockClear();
    expect((await resolve(r, "npx", ["foo@1.2.3"], { mode: "check", previous: [prev] }))[0]).toEqual(prev);
    expect((await resolve(r, "npx", ["foo@1.2.4"], { mode: "check", previous: [prev] }))[0]).toMatchObject({ status: "unpinned", reason: "not prefetched yet; run suit review" });
    expect((await resolve(r, "npx", ["foo@1.2.3"], { mode: "check" }))[0]).toMatchObject({ status: "unpinned", reason: "not prefetched yet; run suit review" });
    const dir = path.join(depsDir(), prev.artifact!.id);
    makeWritableRecursive(dir);
    fs.appendFileSync(path.join(dir, prev.artifact!.entry), "//x");
    expect((await resolve(r, "npx", ["foo@1.2.3"], { mode: "check", previous: [prev] }))[0]).toMatchObject({ status: "unpinned", reason: "dependency copy changed" });
    fs.rmSync(dir, { recursive: true });
    const [gone] = await resolve(r, "npx", ["foo@1.2.3"], { mode: "check", previous: [prev] });
    expect(gone).toMatchObject({ status: "unpinned", reason: "dependency copy missing" });
    expect(gone.artifact).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  describe("pypi", () => {
    const H = (c: string) => `sha256:${c.repeat(64)}`;
    const REQS = [
      "cowsay==6.1 \\",
      `    --hash=${H("b")} \\`,
      `    --hash=${H("a")}`,
      "    # via -r requirements.in",
      "extra==2.0 \\",
      `    --hash=${H("c")}`,
      "",
    ].join("\n");

    function fakePython(): string {
      const bin = path.join(outside(), "pybin");
      fs.mkdirSync(bin, { recursive: true });
      const py = path.join(bin, "python3");
      fs.writeFileSync(py, "#!/bin/sh\n");
      fs.chmodSync(py, 0o755);
      return py;
    }

    function uvRun(calls: string[][], reqs = REQS): Runner {
      return (bin, args, opts) => {
        calls.push([bin, ...args]);
        const at = (p: string) => path.resolve(opts!.cwd!, p);
        if (args[0] === "pip" && args[1] === "compile") {
          fs.writeFileSync(at(args[args.indexOf("--output-file") + 1]), reqs);
        } else if (args[0] === "venv") {
          const venv = at(args[1]);
          fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
          fs.symlinkSync(args[args.indexOf("--python") + 1], path.join(venv, "bin", "python"));
        } else if (args[0] === "pip" && args[1] === "install") {
          const venvBin = path.dirname(at(args[args.indexOf("--python") + 1]));
          fs.writeFileSync(path.join(venvBin, "cowsay"), "#!/bin/sh\n");
        } else {
          return { status: 2, stdout: "", stderr: "unexpected" };
        }
        return { status: 0, stdout: "", stderr: "" };
      };
    }

    /** The files of each release in REQS, by hash letter. */
    const FILES: Record<string, string[]> = { cowsay: ["a", "b"], extra: ["c"] };
    interface PypiFixture {
      /** Releases whose files are all sdists. */
      sdistOnly?: string[];
      /** Override a release's file hash letters. */
      files?: Record<string, string[]>;
      /** Override one file's upload time, by hash letter. */
      fileTimes?: Record<string, string>;
    }
    /**
     * Release JSON: each file with its sha256 and upload time `t[name]`, plus
     * a young file whose hash is never installed (it must not count).
     */
    const pypiTimes = (t: Record<string, string>, fx: PypiFixture = {}): Fetcher => async (url) => ({
      ok: true,
      status: 200,
      json: async () => {
        const name = url.split("/")[4];
        const files = (fx.files?.[name] ?? FILES[name] ?? []).map((c) => ({
          packagetype: fx.sdistOnly?.includes(name) ? "sdist" : "bdist_wheel",
          digests: { sha256: c.repeat(64) },
          upload_time_iso_8601: fx.fileTimes?.[c] ?? t[name],
        }));
        files.push({
          packagetype: fx.sdistOnly?.includes(name) ? "sdist" : "bdist_wheel",
          digests: { sha256: "f".repeat(64) },
          upload_time_iso_8601: "2026-12-02T00:00:00.000000Z",
        });
        return { urls: files };
      },
    });

    it("one environment per owner with hashes and the interpreter as a host record", async () => {
      const py = fakePython();
      const calls: string[][] = [];
      const urls: string[] = [];
      const fetch: Fetcher = async (u) => (urls.push(u), pypiTimes({ cowsay: old, extra: old })(u));
      const r = defaultResolver({ run: uvRun(calls), fetch, pathEnv: path.dirname(py) });
      const out = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"]);
      expect(out).toHaveLength(3);
      const [main, extra, interp] = out;
      const closure = [
        { name: "cowsay", version: "6.1", integrity: `${H("a")},${H("b")}`, publishedAt: old },
        { name: "extra", version: "2.0", integrity: H("c"), publishedAt: old },
      ];
      expect(main).toMatchObject({ kind: "pypi", spec: "cowsay==6.1", status: "pinned", closure });
      expect(main.artifact!.entry).toBe("venv/bin/cowsay");
      expect(extra).toMatchObject({ kind: "pypi", spec: "extra==2.0", status: "pinned", closure, artifact: main.artifact });
      expect(interp).toEqual({
        key: `dep:mcp:s:host:${fs.realpathSync.native(py)}`,
        owner: "mcp:s",
        kind: "host",
        spec: fs.realpathSync.native(py),
        status: "pinned",
        resolvedPath: fs.realpathSync.native(py),
        addedFor: main.key,
      });
      // One environment: one compile, one venv, one install.
      expect(calls.map((c) => [c[0], c[1], c[1] === "pip" ? c[2] : ""])).toEqual([["uv", "pip", "compile"], ["uv", "venv", ""], ["uv", "pip", "install"]]);
      expect(calls[0]).toContain("--generate-hashes");
      expect(calls[0]).toContain("--no-header");
      expect(calls[0]).toContain(`--exclude-newer=${CUTOFF}`);
      // No builds, no user config, the public index (rulings 1, 2, 5).
      for (const c of [calls[0], calls[2]]) {
        expect(c).toEqual(expect.arrayContaining(["--only-binary", ":all:", "--no-config", "--index-url", "https://pypi.org/simple"]));
        expect(c[c.indexOf("--only-binary") + 1]).toBe(":all:");
        expect(c[c.indexOf("--index-url") + 1]).toBe("https://pypi.org/simple");
      }
      expect(calls[2]).toContain("--link-mode=copy");
      expect(calls[1]).toContain("--no-config");
      expect(calls[1]).toContain("--relocatable");
      expect(calls[1][calls[1].indexOf("--python") + 1]).toBe(fs.realpathSync.native(py));
      expect(calls[2]).toEqual(expect.arrayContaining(["--require-hashes", "--no-deps"]));
      expect(urls.sort()).toEqual(["https://pypi.org/pypi/cowsay/6.1/json", "https://pypi.org/pypi/extra/2.0/json"]);
      const dir = path.join(depsDir(), main.artifact!.id);
      expect(fs.readlinkSync(path.join(dir, "venv", "bin", "python"))).toBe(fs.realpathSync.native(py));
      expect(fs.readFileSync(path.join(dir, "requirements.in"), "utf8")).toBe("cowsay==6.1\nextra==2.0\n");
      expect(verifyDepArtifact(main)).toEqual({ ok: true });

      // Check mode reuses the environment and carries the interpreter over.
      calls.length = 0;
      const again = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"], { mode: "check", previous: out });
      expect(again).toEqual(out);
      expect(calls).toEqual([]);
    });

    it("a young package in the environment refuses every package of it; the override records itself", async () => {
      const py = fakePython();
      const calls: string[][] = [];
      const r = defaultResolver({ run: uvRun(calls), fetch: pypiTimes({ cowsay: old, extra: young }), pathEnv: path.dirname(py) });
      const out = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"]);
      expect(out).toHaveLength(2);
      for (const d of out) expect(d).toMatchObject({ status: "unpinned", reason: "extra@2.0 was published less than 5 days ago; pass --allow-young-deps to use it" });
      expect(depsEntries()).toEqual([]);
      calls.length = 0;
      const over = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"], { allowYoungDeps: true });
      expect(over[0]).toMatchObject({ status: "pinned", ageOverride: true });
      expect(calls[0].some((a) => a.startsWith("--exclude-newer"))).toBe(false);
    });

    it("a newer file in the installed hash set dates the release: an old release with a young wheel refuses", async () => {
      const py = fakePython();
      const calls: string[][] = [];
      const r = defaultResolver({ run: uvRun(calls), fetch: pypiTimes({ cowsay: old, extra: old }, { fileTimes: { b: young } }), pathEnv: path.dirname(py) });
      const out = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"]);
      expect(out[0]).toMatchObject({ status: "unpinned", reason: "cowsay@6.1 was published less than 5 days ago; pass --allow-young-deps to use it" });
      const [over] = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"], { allowYoungDeps: true });
      expect(over).toMatchObject({ status: "pinned", ageOverride: true });
      expect(over.closure![0]).toMatchObject({ name: "cowsay", publishedAt: young });
    });

    it("a requirement hash the registry doesn't list refuses, naming the package", async () => {
      const py = fakePython();
      const r = defaultResolver({ run: uvRun([]), fetch: pypiTimes({ cowsay: old, extra: old }, { files: { cowsay: ["a"] } }), pathEnv: path.dirname(py) });
      const [main] = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"]);
      expect(main).toMatchObject({ status: "unpinned", reason: `cowsay@6.1: the hash ${H("b")} is not one of the registry's files` });
      expect(depsEntries()).toEqual([]);
    });

    it("a package without a wheel is refused, never built (direct before compile, transitive after)", async () => {
      const py = fakePython();
      const calls: string[][] = [];
      const direct = defaultResolver({ run: uvRun(calls), fetch: pypiTimes({ cowsay: old }, { sdistOnly: ["cowsay"] }), pathEnv: path.dirname(py) });
      expect((await resolve(direct, "uvx", ["cowsay==6.1"]))[0]).toMatchObject({ status: "unpinned", reason: "cowsay has no wheel; strongsuit doesn't build packages at review" });
      expect(calls).toEqual([]);
      const transitive = defaultResolver({ run: uvRun(calls), fetch: pypiTimes({ cowsay: old, extra: old }, { sdistOnly: ["extra"] }), pathEnv: path.dirname(py) });
      expect((await resolve(transitive, "uvx", ["cowsay==6.1"]))[0]).toMatchObject({ status: "unpinned", reason: "extra has no wheel; strongsuit doesn't build packages at review" });
      expect(calls.map((c) => c[2])).toEqual(["compile"]);
      expect(depsEntries()).toEqual([]);
    });

    it("a gone interpreter: check mode re-resolves it and the copy no longer verifies", async () => {
      const py = fakePython();
      const r = defaultResolver({ run: uvRun([]), fetch: pypiTimes({ cowsay: old, extra: old }), pathEnv: path.dirname(py) });
      const out = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"]);
      expect(out.every((d) => d.status === "pinned")).toBe(true);
      fs.rmSync(py);
      expect(verifyDepArtifact(out[0])).toEqual({ ok: false, reason: "broken" });
      const again = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"], { mode: "check", previous: out });
      expect(again[0]).toMatchObject({ status: "unpinned", reason: "dependency copy broken" });
      // The interpreter record is carried over only with a reused main record; check it directly too.
      const [interp] = await r.resolve([out[2]], { mode: "check", now, previous: out });
      expect(interp).toMatchObject({ kind: "host", status: "unpinned", reason: "not found" });
    });

    // POSIX-only: it drops the exec bit, which Windows doesn't have.
    it.skipIf(process.platform === "win32")("check mode re-resolves a carried-over interpreter that is still there", async () => {
      const py = fakePython();
      const r = defaultResolver({ run: uvRun([]), fetch: pypiTimes({ cowsay: old, extra: old }), pathEnv: path.dirname(py) });
      const out = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"]);
      fs.chmodSync(py, 0o644);
      const again = await resolve(r, "uvx", ["--with", "extra==2.0", "cowsay==6.1"], { mode: "check", previous: out });
      expect(again).toHaveLength(3);
      expect(again[2]).toMatchObject({ kind: "host", addedFor: out[0].key, status: "unpinned", reason: "not found" });
    });

    it("an unpinned package in the environment keeps the others from being prefetched", async () => {
      const py = fakePython();
      const calls: string[][] = [];
      const r = defaultResolver({ run: uvRun(calls), fetch: pypiTimes({}), pathEnv: path.dirname(py) });
      const [main, extra] = await resolve(r, "uvx", ["--with", "extra@next", "cowsay==6.1"]);
      expect(main).toMatchObject({ status: "unpinned", reason: "shares an environment with 'extra@next', which is not pinned" });
      expect(extra).toMatchObject({ status: "unpinned", reason: "no exact version (got 'next')" });
      expect(calls).toEqual([]);
    });

    it("a requirement without hashes unpins", async () => {
      const py = fakePython();
      const r = defaultResolver({ run: uvRun([], "cowsay==6.1\n"), fetch: pypiTimes({ cowsay: old }), pathEnv: path.dirname(py) });
      const [main] = await resolve(r, "uvx", ["cowsay==6.1"]);
      expect(main).toMatchObject({ status: "unpinned", reason: expect.stringMatching(/hash/) });
      expect(depsEntries()).toEqual([]);
    });

    it("no host python unpins", async () => {
      const empty = path.join(home(), "empty");
      fs.mkdirSync(empty);
      const r = defaultResolver({ run: uvRun([]), fetch: pypiTimes({}), pathEnv: empty });
      expect((await resolve(r, "uvx", ["cowsay==6.1"]))[0]).toMatchObject({ status: "unpinned", reason: "no python3 found on PATH for the environment" });
    });
  });

  it("host programs are approved by path only (Q2)", async () => {
    const bin = path.join(outside(), "bin");
    fs.mkdirSync(bin);
    const tool = path.join(bin, "tool");
    fs.writeFileSync(tool, "v1");
    fs.chmodSync(tool, 0o755);
    const r = defaultResolver({ pathEnv: bin });
    const before = await resolve(r, "tool", []);
    fs.writeFileSync(tool, "v2");
    expect(await resolve(r, "tool", [])).toEqual(before);
    expect(before[0]).toMatchObject({ status: "pinned", resolvedPath: fs.realpathSync.native(tool) });
    expect(await resolve(r, "tool", [], { mode: "check" })).toEqual(before);
  });

  it("on win32 a bare command is also looked up with each PATHEXT suffix (node finds node.exe)", async () => {
    const bin = path.join(outside(), "bin");
    fs.mkdirSync(bin);
    const exe = path.join(bin, "tool.EXE");
    fs.writeFileSync(exe, "v1");
    fs.chmodSync(exe, 0o755);
    const win = defaultResolver({ pathEnv: bin, platform: "win32", pathExt: ".COM;.EXE" });
    expect((await resolve(win, "tool", []))[0]).toMatchObject({ status: "pinned", launchPath: exe, resolvedPath: fs.realpathSync.native(exe) });
    // An explicit path without its suffix too; elsewhere PATHEXT plays no part.
    expect((await resolve(win, path.join(bin, "tool"), []))[0]).toMatchObject({ status: "pinned", launchPath: exe });
    expect((await resolve(defaultResolver({ pathEnv: bin, platform: "linux", pathExt: ".EXE" }), "tool", []))[0]).toMatchObject({
      status: "unpinned",
      reason: "not found",
    });
  });

  it.skipIf(!posix)("a host found through a symlink launches by that path; the realpath stays the approval key", async () => {
    const realDir = path.join(outside(), "real");
    const venvBin = path.join(outside(), "venv", "bin");
    fs.mkdirSync(realDir);
    fs.mkdirSync(venvBin, { recursive: true });
    for (const v of ["3.11", "3.12"]) {
      fs.writeFileSync(path.join(realDir, `python${v}`), "#!/bin/sh\n");
      fs.chmodSync(path.join(realDir, `python${v}`), 0o755);
    }
    const link = path.join(venvBin, "python");
    fs.symlinkSync(path.join(realDir, "python3.11"), link);
    const r = defaultResolver({ pathEnv: venvBin });
    const want = { kind: "host", status: "pinned", launchPath: link, resolvedPath: fs.realpathSync(path.join(realDir, "python3.11")) };
    expect((await resolve(r, "python", ["-V"]))[0]).toMatchObject(want);
    // A path as written is kept as written; check mode resolves both again.
    expect((await resolve(r, link, ["-V"]))[0]).toMatchObject(want);
    expect((await resolve(r, "python", ["-V"], { mode: "check" }))[0]).toMatchObject(want);
    // Repointing the link changes the approval key (drift); the launch path stays.
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(realDir, "python3.12"), link);
    const [moved] = await resolve(r, "python", ["-V"], { mode: "check" });
    expect(moved).toMatchObject({ launchPath: link, resolvedPath: fs.realpathSync(path.join(realDir, "python3.12")) });
    // A program that isn't found loses both.
    const [gone] = await resolve(defaultResolver({ pathEnv: realDir }), "python", ["-V"]);
    expect(gone).toMatchObject({ status: "unpinned", reason: "not found" });
    expect(gone.launchPath).toBeUndefined();
    expect(gone.resolvedPath).toBeUndefined();
  });

  it.skipIf(!posix)("a program inside a suit tree has no record (D5); a bare name found in a tree, or one elsewhere under strongsuit's home, is refused", async () => {
    const tree = writeLibraryFile("skills", "s", { "SKILL.md": "x", "server.sh": "#!/bin/sh\n" });
    const inHome = path.join(home(), "bin", "tool");
    fs.mkdirSync(path.dirname(inHome));
    fs.mkdirSync(depsDir(), { recursive: true });
    const inDeps = path.join(depsDir(), "tool");
    const loose = path.join(libraryDir(), "loose.sh");
    for (const f of [path.join(tree, "server.sh"), loose, inHome, inDeps]) {
      fs.writeFileSync(f, "#!/bin/sh\n");
      fs.chmodSync(f, 0o755);
    }
    const r = defaultResolver({ pathEnv: "" });
    const server = path.join(tree, "server.sh");
    // The tree hash approves it, in the MCP form and the hook form: nothing to resolve.
    expect(await resolve(r, server, ["--x"])).toEqual([]);
    expect(await r.resolve(detectHookDeps("hook:h", `${server} --x`), { mode: "prefetch", now })).toEqual([]);
    // Found on PATH, a program in the library is not the tree's reviewed copy: refused.
    expect((await resolve(defaultResolver({ pathEnv: tree }), "server.sh", []))[0]).toMatchObject({ kind: "host", status: "unpinned", reason: OWNED_PROGRAM });
    // Inside the library outside a tree, in the dependency store, elsewhere in the home.
    for (const p of [loose, inDeps, inHome]) {
      expect((await resolve(r, p, []))[0], p).toMatchObject({ kind: "host", status: "unpinned", reason: OWNED_PROGRAM });
    }
    // A link outside the home that lands inside it is placed by where it lands.
    const link = path.join(outside(), "tool");
    fs.symlinkSync(inHome, link);
    expect((await resolve(r, link, []))[0]).toMatchObject({ status: "unpinned", reason: OWNED_PROGRAM });
    // R25: the default cache too, when STRONGSUIT_CACHE points elsewhere.
    const xdg = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = fs.realpathSync(fs.mkdtempSync(path.join(outside(), "xdg-")));
      const inDefault = path.join(defaultStrongsuitCache(), "deps", "x", "tool");
      fs.mkdirSync(path.dirname(inDefault), { recursive: true });
      fs.writeFileSync(inDefault, "#!/bin/sh\n");
      fs.chmodSync(inDefault, 0o755);
      expect((await resolve(r, inDefault, []))[0]).toMatchObject({ kind: "host", status: "unpinned", reason: OWNED_PROGRAM });
    } finally {
      if (xdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = xdg;
    }
  });

  it("host lookup: a path is used directly; a missing program is not found", async () => {
    const bin = path.join(outside(), "bin");
    fs.mkdirSync(bin);
    const tool = path.join(bin, "tool");
    fs.writeFileSync(tool, "v1");
    fs.chmodSync(tool, 0o755);
    const r = defaultResolver({ pathEnv: path.join(home(), "nowhere") });
    expect((await resolve(r, tool, []))[0]).toMatchObject({ status: "pinned", resolvedPath: fs.realpathSync.native(tool) });
    expect((await resolve(r, "tool", []))[0]).toMatchObject({ status: "unpinned", reason: "not found" });
    expect((await resolve(r, path.join(bin, "gone"), []))[0]).toMatchObject({ status: "unpinned", reason: "not found" });
    // A ~/ path is looked up under the user's home (HOME on POSIX) and launched by its absolute path.
    if (posix) {
      const savedHome = process.env.HOME;
      process.env.HOME = outside();
      try {
        expect((await resolve(r, "~/bin/tool", []))[0]).toMatchObject({ status: "pinned", launchPath: tool, resolvedPath: fs.realpathSync.native(tool) });
      } finally {
        process.env.HOME = savedHome;
      }
    }
    if (posix) {
      const plain = path.join(bin, "plain");
      fs.writeFileSync(plain, "x");
      fs.chmodSync(plain, 0o644);
      const rr = defaultResolver({ pathEnv: bin });
      expect((await resolve(rr, "plain", []))[0]).toMatchObject({ status: "unpinned", reason: "not found" });
    }
  });

  it("oci digests and records that aren't pinned pass through unchanged", async () => {
    const r = defaultResolver({ run: () => { throw new Error("no run"); }, fetch: async () => { throw new Error("no fetch"); } });
    const img = `img@sha256:${"a".repeat(64)}`;
    for (const mode of ["prefetch", "check"] as const) {
      expect(await resolve(r, "docker", ["run", img], { mode })).toEqual(detectDeps("mcp:s", "docker", ["run", img]));
      expect(await resolve(r, "npx", ["foo@next"], { mode })).toEqual(detectDeps("mcp:s", "npx", ["foo@next"]));
      expect(await resolve(r, "./rel", [], { mode, previous: [] })).toEqual(detectDeps("mcp:s", "./rel", []));
    }
  });
});

describe("floating packages: the lock pins them (D2)", () => {
  const NOW = now;
  let reg: FakeRegistry;
  const fakeNpm = (o: { installs: string; deps?: Record<string, string> }): FakeRegistry =>
    (reg = fakeRegistry({ latest: { pkg: o.installs }, deps: o.deps ?? {} }));
  const resolveWith = (r: FakeRegistry, deps: DepRecord[], opts: DepResolveOptions) =>
    defaultResolver({ run: r.run, fetch: r.fetch, pathEnv: r.pythonDir }).resolve(deps, opts);
  const floating = (kind: "npm" | "pypi", name: string): DepRecord =>
    detectDeps("mcp:s", kind === "npm" ? "npx" : "uvx", kind === "npm" ? ["-y", name] : [name])[0];
  const npmCalls = () => reg.calls.filter((c) => c[0] === "npm");
  const lastNpmArgs = () => npmCalls()[npmCalls().length - 1];

  it("a floating npm package is pinned to the newest release at least 5 days old (Review Focus 4)", async () => {
    const [r] = await resolveWith(fakeNpm({ installs: "3.2.0" }), [floating("npm", "pkg")], { mode: "prefetch", now: NOW });
    expect(r).toMatchObject({ status: "pinned", version: "3.2.0", floating: true });
    expect(lastNpmArgs()).toContain(`--before=${new Date(NOW.getTime() - 5 * 86_400_000).toISOString()}`);
    const root = JSON.parse(fs.readFileSync(path.join(depsDir(), r.artifact!.id, "package.json"), "utf8"));
    expect(root.dependencies).toEqual({ pkg: "latest" });
    expect(r.closure).toEqual([expect.objectContaining({ name: "pkg", version: "3.2.0" })]);
    expect(verifyDepArtifact(r)).toEqual({ ok: true });
  });

  it("a range installs the range; @latest installs latest", async () => {
    const npm = fakeNpm({ installs: "3.2.0" });
    const [ranged] = await resolveWith(npm, detectDeps("mcp:s", "npx", ["pkg@^3"]), { mode: "prefetch", now: NOW });
    expect(ranged).toMatchObject({ status: "pinned", version: "3.2.0", floating: true, spec: "pkg@^3" });
    expect(JSON.parse(fs.readFileSync(path.join(depsDir(), ranged.artifact!.id, "package.json"), "utf8")).dependencies).toEqual({ pkg: "^3" });
    const [tagged] = await resolveWith(npm, detectDeps("mcp:s", "npx", ["pkg@latest"]), { mode: "prefetch", now: NOW });
    expect(tagged).toMatchObject({ status: "pinned", version: "3.2.0" });
  });

  it("a later review keeps the pin; --update moves it", async () => {
    const npm = fakeNpm({ installs: "3.2.0" });
    const [prev] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW });
    npm.latest.pkg = "3.4.0";
    npm.calls.length = 0;
    const [kept] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW, previous: [prev] });
    expect(kept).toEqual(prev);
    expect(npm.calls).toEqual([]);
    const [moved] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW, previous: [prev], update: true });
    expect(moved).toMatchObject({ status: "pinned", version: "3.4.0", floating: true });
    expect(npmCalls()).toHaveLength(1);
    // Check mode reuses a floating record's pin too.
    expect(await resolveWith(npm, [floating("npm", "pkg")], { mode: "check", previous: [moved] })).toEqual([moved]);
  });

  it("a failed --update keeps the recorded pin with a warning while its copy verifies (principle 7)", async () => {
    const npm = fakeNpm({ installs: "3.2.0" });
    const [prev] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW });
    const failing = defaultResolver({ run: () => ({ status: 1, stdout: "", stderr: "" }), fetch: npm.fetch });
    const warnings: string[] = [];
    const opts: DepResolveOptions = { mode: "prefetch", now: NOW, previous: [prev], update: true, warn: (m) => warnings.push(m) };
    expect(await failing.resolve([floating("npm", "pkg")], opts)).toEqual([prev]);
    expect(warnings).toEqual(["--update couldn't resolve npm 'pkg'; keeping the reviewed pin 3.2.0"]);
    // A copy that no longer verifies: the failure stands.
    makeWritableRecursive(path.join(depsDir(), prev.artifact!.id));
    fs.rmSync(path.join(depsDir(), prev.artifact!.id), { recursive: true });
    warnings.length = 0;
    const [gone] = await failing.resolve([floating("npm", "pkg")], opts);
    expect(gone).toMatchObject({ status: "unpinned", reason: "npm install failed (exit 1)" });
    expect(warnings).toEqual([]);
  });

  it("a repair with no recorded dependency set fails closed", async () => {
    const npm = fakeNpm({ installs: "3.2.0" });
    const [prev] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW });
    makeWritableRecursive(path.join(depsDir(), prev.artifact!.id));
    fs.rmSync(path.join(depsDir(), prev.artifact!.id), { recursive: true });
    npm.calls.length = 0;
    const [r] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW, previous: [{ ...prev, closure: [] }] });
    expect(r).toMatchObject({ status: "unpinned", reason: "the lock records no dependency set for this package; its copy can't be repaired" });
    expect(npm.calls).toEqual([]);
  });

  it("--update that finds the same release keeps the record as it was", async () => {
    const npm = fakeNpm({ installs: "3.2.0" });
    const [prev] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW });
    const [same] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW, previous: [prev], update: true });
    expect(same).toEqual(prev);
  });

  it("--allow-young-deps installs a floating package without --before and records the override", async () => {
    const npm = fakeNpm({ installs: "3.5.0" });
    npm.published["pkg@3.5.0"] = young;
    const [r] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW, allowYoungDeps: true });
    expect(r).toMatchObject({ status: "pinned", version: "3.5.0", floating: true, ageOverride: true });
    expect(lastNpmArgs().some((a) => a.startsWith("--before"))).toBe(false);
  });

  it("no release old enough (ETARGET) names the package and the override", async () => {
    const r = defaultResolver({ run: () => ({ status: 1, stdout: "", stderr: "npm error code ETARGET" }), fetch: times({}) });
    const [dep] = await r.resolve([floating("npm", "pkg")], { mode: "prefetch", now });
    expect(dep).toMatchObject({ status: "unpinned", floating: true, reason: "no release of pkg is at least 5 days old; pass --allow-young-deps to use a newer one" });
  });

  it("a floating pypi package is pinned to the version uv chose under the cutoff", async () => {
    const py = fakeRegistry({ latest: { pkg: "2.1" } });
    const [r] = await resolveWith(py, [floating("pypi", "pkg")], { mode: "prefetch", now: NOW });
    expect(r).toMatchObject({ status: "pinned", version: "2.1", floating: true, artifact: { entry: "venv/bin/pkg" } });
    const compile = py.calls.find((c) => c[2] === "compile")!;
    expect(compile).toContain(`--exclude-newer=${CUTOFF}`);
    expect(fs.readFileSync(path.join(depsDir(), r.artifact!.id, "requirements.in"), "utf8")).toBe("pkg\n");
    const [ranged] = await resolveWith(py, detectDeps("mcp:s", "uvx", ["pkg>=2,<3"]), { mode: "prefetch", now: NOW });
    expect(fs.readFileSync(path.join(depsDir(), ranged.artifact!.id, "requirements.in"), "utf8")).toBe("pkg>=2,<3\n");
    expect(ranged).toMatchObject({ status: "pinned", version: "2.1" });
  });

  it("a verified previous pypi environment is reused with its interpreter", async () => {
    const py = fakeRegistry({ latest: { pkg: "2.1" } });
    const first = await resolveWith(py, [floating("pypi", "pkg")], { mode: "prefetch", now: NOW });
    py.latest.pkg = "2.2";
    py.calls.length = 0;
    const again = await resolveWith(py, [floating("pypi", "pkg")], { mode: "prefetch", now: NOW, previous: first });
    expect(again).toEqual(first);
    expect(py.calls).toEqual([]);
  });

  it("a missing copy is fetched again at the recorded version, --before its publish time plus one second", async () => {
    const npm = fakeNpm({ installs: "3.2.0" });
    npm.published["pkg@3.2.0"] = "2026-10-01T00:00:00.000Z";
    const [prev] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW });
    makeWritableRecursive(path.join(depsDir(), prev.artifact!.id));
    fs.rmSync(path.join(depsDir(), prev.artifact!.id), { recursive: true });
    // A newer release, old enough now: the repair must not take it.
    npm.latest.pkg = "3.4.0";
    npm.published["pkg@3.4.0"] = "2026-11-20T00:00:00.000Z";
    const [repaired] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW, previous: [prev] });
    expect(lastNpmArgs()).toContain("--before=2026-10-01T00:00:01.000Z");
    // The same request and the same closure: the same copy, so the review detail doesn't change.
    expect(repaired).toEqual(prev);
    expect(verifyDepArtifact(repaired)).toEqual({ ok: true });
  });

  it("a repair with a different closure replaces the record and names what changed", async () => {
    const npm = fakeNpm({ installs: "3.2.0", deps: { dep: "1.0.0", gone: "1.0.0" } });
    const [prev] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW });
    makeWritableRecursive(path.join(depsDir(), prev.artifact!.id));
    fs.rmSync(path.join(depsDir(), prev.artifact!.id), { recursive: true });
    npm.deps = { dep: "1.0.1" };
    const [repaired] = await resolveWith(npm, [floating("npm", "pkg")], { mode: "prefetch", now: NOW, previous: [prev] });
    expect(repaired).toMatchObject({
      status: "pinned",
      version: "3.2.0",
      closureChange: { added: ["dep@1.0.1"], removed: ["dep@1.0.0", "gone@1.0.0"] },
    });
    expect(repaired.closure!.map((c) => `${c.name}@${c.version}`)).toEqual(["dep@1.0.1", "pkg@3.2.0"]);
  });
});

describe("fakeResolver (test helper)", () => {
  it("pins a floating package to 0.0.0-test", async () => {
    const [npm] = await fakeResolver.resolve(detectDeps("mcp:a", "npx", ["-y", "foo"]), { mode: "prefetch" });
    expect(npm).toMatchObject({ status: "pinned", version: "0.0.0-test", floating: true, artifact: { entry: "bin.js" } });
  });

  it("maps host programs, and any other bare command to /usr/bin/<name> (C9)", async () => {
    const out = await fakeResolver.resolve(
      [...detectDeps("mcp:a", "node", []), ...detectDeps("mcp:b", "jq", []), ...detectDeps("hook:x", "a", [])],
      { mode: "prefetch" },
    );
    expect(out.map((d) => [d.status, d.launchPath, d.resolvedPath])).toEqual([
      ["pinned", "/usr/bin/node", "/usr/bin/node"],
      ["pinned", "/usr/bin/jq", "/usr/bin/jq"],
      ["pinned", "/usr/bin/a", "/usr/bin/a"],
    ]);
    const [missing] = await fakeResolver.resolve(detectDeps("mcp:c", "/nonexistent/tool", []), { mode: "prefetch" });
    expect(missing).toMatchObject({ status: "unpinned", reason: "not found" });
  });

  it("gives packages a real one-file copy with valid-shaped digests, and reuses it in check mode", async () => {
    const [npm] = await fakeResolver.resolve(detectDeps("mcp:a", "npx", ["foo@1.2.3"]), { mode: "prefetch" });
    expect(npm).toMatchObject({ status: "pinned", artifact: { entry: "bin.js" } });
    expect(npm.closure![0].integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    expect(Date.parse(npm.closure![0].publishedAt)).toBeLessThan(Date.now() - MIN_RELEASE_AGE_DAYS * 86_400_000);
    expect(verifyDepArtifact(npm)).toEqual({ ok: true });
    const [py] = await fakeResolver.resolve(detectDeps("mcp:b", "uvx", ["cow==1.0"]), { mode: "prefetch" });
    expect(py.closure![0].integrity).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(py.artifact!.id).not.toBe(npm.artifact!.id);
    expect(verifyDepArtifact(py)).toEqual({ ok: true });
    const again = await fakeResolver.resolve(detectDeps("mcp:a", "npx", ["foo@1.2.3"]), { mode: "check", previous: [npm] });
    expect(again).toEqual([npm]);
  });
});
