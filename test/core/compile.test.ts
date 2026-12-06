import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../src/core/adapter.js";
import { compileInputHash, makeCompileInput, type BuiltSuit, type CompileInput } from "../../src/core/build.js";
import { cacheKey, compile, SecretInOutputError, type CompileResult } from "../../src/core/compile.js";
import { canonicalJson, digestOf } from "../../src/core/hash.js";
import { pruneCache } from "../../src/core/prune.js";
import { cacheDir, depsDir, strongsuitCache, strongsuitHome } from "../../src/core/home.js";
import { setReadOnlyModes } from "../../src/core/publish.js";
import { treeHash, walkTree } from "../../src/core/tree.js";
import type { CapabilityTable } from "../../src/core/adapter.js";
import { builtFrom, fakeCaps, makeFakeAdapter, makeWritableRecursive, useTempHome } from "./helpers.js";

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "compile-worker.ts");
const TOKEN = "ghp_supersecretvalue0123456789abcd";
const KEY_RE = /^[0-9a-f]{64}$/;

interface SampleOver {
  mcp?: string;
  caps?: CapabilityTable;
  model?: string;
}

function inputOf(suit: BuiltSuit, over: SampleOver = {}): CompileInput {
  return makeCompileInput({
    suit,
    harness: "claude",
    harnessBinary: "claude",
    harnessVersion: "1",
    adapterVersion: "1.0.0",
    entryPoint: "interactive",
    skipped: [],
    ambient: { items: [], hash: digestOf([]) },
    caps: over.caps ?? fakeCaps(),
    validator: "native",
    ...(over.model === undefined ? {} : { model: over.model }),
  });
}

/** A reviewed one-layer suit with skill `s` (plus `over.mcp` lines under `mcp:`), as a CompileInput. */
async function sampleInput(over: SampleOver = {}): Promise<CompileInput> {
  const mcp = over.mcp === undefined ? "" : `mcp:\n${over.mcp}`;
  const built = await builtFrom({ sample: { yaml: `skills: [s]\n${mcp}`, skills: { s: "a sample skill\n" } } }, "sample");
  return inputOf(built, over);
}

const tmpNames = (): string[] => fs.readdirSync(cacheDir()).filter((n) => n.startsWith(".tmp-"));
const badNames = (): string[] => fs.readdirSync(cacheDir()).filter((n) => n.startsWith(".bad-"));
const keyNames = (): string[] => fs.readdirSync(cacheDir()).filter((n) => KEY_RE.test(n));

/** What `fn` throws (undefined when it returns). */
function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

/** The fake adapter with `edit` applied to its output. */
function editedAdapter(edit: (out: ReturnType<Adapter["compile"]>) => void): Adapter {
  const base = makeFakeAdapter();
  return {
    ...base,
    compile(input, io) {
      const out = base.compile(input, io);
      edit(out);
      return out;
    },
  };
}

describe("compile", () => {
  useTempHome();
  afterEach(() => {
    delete process.env.GH_TOKEN;
  });

  it("rebuilds deterministically and reuses an identical entry", async () => {
    const a = makeFakeAdapter();
    const input = await sampleInput();
    const r1 = compile(input, a);
    const r2 = compile(input, a);
    expect(r1.reused).toBe(false);
    expect(r2).toMatchObject({ reused: true, key: r1.key, artifactDir: r1.artifactDir });
    expect(a.calls.compile).toBe(2);
    expect(tmpNames()).toEqual([]);
    expect(r1.key).toBe(cacheKey(input));
    expect(r1.key).toBe(input.hash);
    expect(r1.artifactDir).toBe(path.join(cacheDir(), r1.key, "artifact"));
    expect(r2.args).toEqual(r1.args);
    // The adapter got finalDir, not the tmp dir.
    expect(r1.args.slice(0, 2)).toEqual(["--suit-dir", r1.artifactDir]);
    const entry = path.dirname(r1.artifactDir);
    expect(fs.readdirSync(entry).sort()).toEqual(["artifact", "result.json"]);
    const stored = JSON.parse(fs.readFileSync(path.join(entry, "result.json"), "utf8"));
    expect(stored).toEqual({ args: r1.args, env: r1.env, notes: r1.notes, digest: treeHash(walkTree(r1.artifactDir)) });
    expect(fs.readFileSync(path.join(entry, "result.json"), "utf8")).toBe(canonicalJson(stored));
    expect(fs.readFileSync(path.join(r1.artifactDir, "skills", "s", "SKILL.md"), "utf8")).toBe("a sample skill\n");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(r1.artifactDir, "suit.json")).mode & 0o222).toBe(0);
      expect(fs.statSync(r1.artifactDir).mode & 0o222).toBe(0);
      expect(fs.statSync(entry).mode & 0o222).toBe(0);
    }
  });

  it("an entry changed together with its result.json and the index is still replaced (Codex 7)", async () => {
    const a = makeFakeAdapter();
    const input = await sampleInput();
    const r = compile(input, a);
    const entry = path.dirname(r.artifactDir);
    makeWritableRecursive(entry);
    fs.writeFileSync(path.join(r.artifactDir, "suit.json"), "tampered");
    const digest = treeHash(walkTree(r.artifactDir));
    const res = JSON.parse(fs.readFileSync(path.join(entry, "result.json"), "utf8"));
    res.digest = digest;
    fs.writeFileSync(path.join(entry, "result.json"), canonicalJson(res));
    fs.writeFileSync(path.join(cacheDir(), "index.json"), canonicalJson({ [r.key]: { digest, lastUsed: "" } }));
    expect(compile(input, a).reused).toBe(false);
    expect(fs.readFileSync(path.join(r.artifactDir, "suit.json"), "utf8")).not.toBe("tampered");
    expect(badNames().length).toBe(1);
    // The replaced entry is kept, never deleted (a session may be reading it).
    expect(fs.readFileSync(path.join(cacheDir(), badNames()[0], "artifact", "suit.json"), "utf8")).toBe("tampered");
    const index = JSON.parse(fs.readFileSync(path.join(cacheDir(), "index.json"), "utf8"));
    expect(index[r.key].digest).toBe(treeHash(walkTree(r.artifactDir)));
    expect(index[r.key].digest).not.toBe(digest);
  });

  it("a read-only entry whose result.json alone differs is moved aside", async () => {
    const a = makeFakeAdapter();
    const input = await sampleInput();
    const r = compile(input, a);
    const entry = path.dirname(r.artifactDir);
    makeWritableRecursive(entry);
    const res = JSON.parse(fs.readFileSync(path.join(entry, "result.json"), "utf8"));
    res.args = [...res.args, "--extra"];
    fs.writeFileSync(path.join(entry, "result.json"), canonicalJson(res));
    setReadOnlyModes(entry);
    const again = compile(input, a);
    expect(again.reused).toBe(false);
    expect(again.args).toEqual(r.args);
    expect(JSON.parse(fs.readFileSync(path.join(entry, "result.json"), "utf8")).args).toEqual(r.args);
    expect(badNames().length).toBe(1);
    expect(tmpNames()).toEqual([]);
  });

  it("an old entry moved aside just now gets a full day before prune removes it", async () => {
    const a = makeFakeAdapter();
    const input = await sampleInput();
    const r = compile(input, a);
    const entry = path.dirname(r.artifactDir);
    makeWritableRecursive(entry);
    fs.writeFileSync(path.join(entry, "result.json"), "{}");
    setReadOnlyModes(entry);
    const weeksAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(entry, weeksAgo, weeksAgo);
    compile(input, a);
    const [bad] = badNames();
    expect(bad).toBeDefined();
    expect(Date.now() - fs.lstatSync(path.join(cacheDir(), bad)).mtimeMs).toBeLessThan(60_000);
    expect(pruneCache({}).removed).not.toContain(`artifacts/${bad}`);
    expect(badNames()).toEqual([bad]);
    expect(pruneCache({ now: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000) }).removed).toContain(`artifacts/${bad}`);
    expect(badNames()).toEqual([]);
  });

  it("an entry that is a link, or has an extra file, is moved aside and never followed", async () => {
    const a = makeFakeAdapter();
    const input = await sampleInput();
    const r = compile(input, a);
    const entry = path.dirname(r.artifactDir);
    // Move the good entry away and leave a link to it in its place.
    const elsewhere = path.join(strongsuitHome(), "elsewhere");
    fs.chmodSync(entry, 0o755);
    fs.renameSync(entry, elsewhere);
    fs.symlinkSync(elsewhere, entry);
    const viaLink = compile(input, a);
    expect(viaLink.reused).toBe(false);
    expect(fs.lstatSync(entry).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(elsewhere, "artifact", "suit.json"))).toBe(true);
    expect(badNames().length).toBe(1);

    makeWritableRecursive(entry);
    fs.writeFileSync(path.join(entry, "extra"), "x");
    expect(compile(input, a).reused).toBe(false);
    expect(fs.readdirSync(entry).sort()).toEqual(["artifact", "result.json"]);
    expect(badNames().length).toBe(2);
  });

  it("a probe that found other flags or hiding mechanisms gives a different key; the effective model reaches the artifact", async () => {
    const a = makeFakeAdapter();
    const built = await builtFrom({ sample: { yaml: "skills: [s]\n", skills: { s: "a sample skill\n" } } }, "sample");
    const before = inputOf(built, { model: "fake-fast" });
    const after = inputOf(built, { model: "fake-fast", caps: fakeCaps({ hide: { strictMcp: false } }) });
    const flagged = inputOf(built, { model: "fake-fast", caps: fakeCaps({ flags: ["--strict-mcp-config"] }) });
    const rf = compile(before, a);
    const rr = compile(after, a);
    const rg = compile(flagged, a);
    expect(rg.key).not.toBe(rf.key);
    expect(rg.key).not.toBe(rr.key);
    expect(rf.key).not.toBe(rr.key);
    expect(rf.artifactDir).not.toBe(rr.artifactDir);
    expect(rf.reused).toBe(false);
    expect(rr.reused).toBe(false);
    expect(fs.readFileSync(path.join(rf.artifactDir, "model.txt"), "utf8")).toBe("fake-fast");
    expect(keyNames().sort()).toEqual([rf.key, rr.key, rg.key].sort());
  });

  it("keeps resolved secrets out of every file (Review Focus 3)", async () => {
    process.env.GH_TOKEN = TOKEN;
    const r = compile(await sampleInput({ mcp: "  gh: {command: jq, env: {GH_TOKEN: '${GH_TOKEN}'}}\n" }), makeFakeAdapter());
    expect(r.env.GH_TOKEN).toEqual({ template: "${GH_TOKEN}", refs: [{ kind: "env", name: "GH_TOKEN" }] });
    const files = walkTree(r.artifactDir).filter((x) => x.type === "file");
    expect(files.length).toBeGreaterThan(0);
    for (const e of files) expect(fs.readFileSync(path.join(r.artifactDir, e.path), "latin1")).not.toContain("ghp_super");
    expect(fs.readFileSync(path.join(path.dirname(r.artifactDir), "result.json"), "latin1")).not.toContain("ghp_super");
  });

  it.each(["file", "arg", "env"] as const)("refuses an adapter leaking a token via %s and leaves no tmp", async (via) => {
    const input = await sampleInput();
    const err = caught(() => compile(input, makeFakeAdapter({ leak: { into: via, token: TOKEN } })));
    expect(err).toBeInstanceOf(SecretInOutputError);
    // The fake adapter's args are ["--suit-dir", finalDir, token].
    expect((err as SecretInOutputError).where).toBe({ file: "file leak.txt", arg: "arg 2", env: "env LEAK" }[via]);
    expect((err as Error).message).not.toContain("ghp_super");
    expect(tmpNames()).toEqual([]);
    expect(keyNames()).toEqual([]);
  });

  it("refuses a token in a note, a binary file scanned in full, and a session path in args or env", async () => {
    const input = await sampleInput();
    const session = path.join(strongsuitHome(), "sessions", "abc");
    const cases: { adapter: Adapter; where: string }[] = [
      { adapter: editedAdapter((o) => o.notes.push({ level: "info", code: "c", message: `see ${TOKEN}` })), where: "note 0" },
      { adapter: editedAdapter((o) => o.args.push(`--log=${session}/log`)), where: "arg 2" },
      { adapter: editedAdapter((o) => (o.env.HOME_DIR = { literal: session })), where: "env HOME_DIR" },
    ];
    const binary: Adapter = {
      ...makeFakeAdapter(),
      compile(i, io) {
        const out = makeFakeAdapter().compile(i, io);
        // 2 MiB of non-UTF-8 bytes, then the token at the very end.
        fs.writeFileSync(path.join(io.writeDir, "blob.bin"), Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 0xff), Buffer.from(TOKEN, "latin1")]));
        return out;
      },
    };
    cases.push({ adapter: binary, where: "file blob.bin" });
    for (const c of cases) {
      const err = caught(() => compile(input, c.adapter));
      expect(err).toBeInstanceOf(SecretInOutputError);
      expect((err as SecretInOutputError).where).toBe(c.where);
      expect((err as Error).message).not.toContain("ghp_super");
    }
    expect(tmpNames()).toEqual([]);
    expect(keyNames()).toEqual([]);
  });

  it("lets the whole-sessions-dir deny glob through (R52), but not a path or glob naming one session", async () => {
    const input = await sampleInput();
    const sessions = path.join(strongsuitHome(), "sessions");
    const withArg = (a: string): Adapter => editedAdapter((o) => o.args.push(a));
    expect(() => compile(input, withArg(`Read(/${sessions}/**)`))).not.toThrow();
    for (const a of [`Read(/${sessions}/abc/**)`, `Read(/${sessions}/**abc)`, `${sessions}/**/x`]) {
      const err = caught(() => compile(input, withArg(a)));
      expect(err).toBeInstanceOf(SecretInOutputError);
      expect((err as SecretInOutputError).where).toBe("arg 2");
    }
  });

  it("binds the artifact placeholder in launch to finalDir before calling the adapter", async () => {
    const input = await sampleInput({ mcp: "  gh: {command: jq, args: ['.']}\n" });
    const { hash: _h, ...fields } = input;
    const unhashed = { ...fields, launch: { ...input.launch, "mcp:gh": { command: "${STRONGSUIT_ARTIFACT}/skills/s/run", args: ["${STRONGSUIT_ARTIFACT}/x"] } } };
    const withVar: CompileInput = { ...unhashed, hash: compileInputHash(unhashed) };
    let seen: CompileInput["launch"] | undefined;
    const base = makeFakeAdapter();
    const spy: Adapter = {
      ...base,
      compile(i, io) {
        seen = i.launch;
        expect(io.finalDir).not.toBe(io.writeDir);
        return base.compile(i, io);
      },
    };
    const r = compile(withVar, spy);
    const bound = r.artifactDir.split(path.sep).join("/");
    expect(seen!["mcp:gh"]).toEqual({ command: `${bound}/skills/s/run`, args: [`${bound}/x`] });
    // The caller's input is left as it was.
    expect(withVar.launch["mcp:gh"].command).toBe("${STRONGSUIT_ARTIFACT}/skills/s/run");
  });

  it("removes the tmp dir when the adapter throws, and refuses a key that is not a digest", async () => {
    const input = await sampleInput();
    const throwing: Adapter = {
      ...makeFakeAdapter(),
      compile(_i, io) {
        fs.mkdirSync(io.writeDir, { recursive: true });
        fs.writeFileSync(path.join(io.writeDir, "half"), "x");
        fs.chmodSync(io.writeDir, 0o555);
        throw new Error("adapter broke");
      },
    };
    expect(() => compile(input, throwing)).toThrow("adapter broke");
    expect(tmpNames()).toEqual([]);
    expect(() => cacheKey({ ...input, hash: "../escape" })).toThrow(/not a sha256 digest/);
    expect(() => compile({ ...input, hash: "../escape" }, makeFakeAdapter())).toThrow(/not a sha256 digest/);
    expect(fs.existsSync(path.join(cacheDir(), "..", "escape"))).toBe(false);
  });

  it("refuses an input whose hash doesn't match its fields, and an adapter for another harness or version (L301)", async () => {
    const input = await sampleInput();
    fs.mkdirSync(cacheDir(), { recursive: true });
    const stale = { ...input, harnessBinary: "other-claude" };
    expect(() => compile(stale, makeFakeAdapter())).toThrow("the input hash doesn't match its fields");
    expect(() => compile(input, makeFakeAdapter({ harness: "codex" }))).toThrow("adapter is for codex, but the input is for claude");
    expect(() => compile(input, { ...makeFakeAdapter(), adapterVersion: "2.0.0" })).toThrow("adapter version 2.0.0 differs from the input's 1.0.0");
    expect(tmpNames()).toEqual([]);
    expect(keyNames()).toEqual([]);
  });

  it("scans the canonical result.json, env refs included (L301)", async () => {
    const input = await sampleInput();
    const refLeak = editedAdapter((o) => (o.env.REF = { template: "${A}", refs: [{ kind: "env", name: TOKEN }] }));
    const err = caught(() => compile(input, refLeak));
    expect(err).toBeInstanceOf(SecretInOutputError);
    expect((err as SecretInOutputError).where).toBe("result.json");
    expect(tmpNames()).toEqual([]);
    expect(keyNames()).toEqual([]);
  });

  it("refuses to publish a tmp entry holding anything besides artifact and result.json (L301)", async () => {
    const input = await sampleInput();
    const base = makeFakeAdapter();
    const stray: Adapter = {
      ...base,
      compile(i, io) {
        const out = base.compile(i, io);
        fs.writeFileSync(path.join(path.dirname(io.writeDir), "extra"), "x");
        return out;
      },
    };
    expect(() => compile(input, stray)).toThrow("the compiled entry must hold only artifact and result.json");
    expect(tmpNames()).toEqual([]);
    expect(keyNames()).toEqual([]);
  });

  it("records each key in index.json with its digest, and rewrites an unreadable index", async () => {
    const input = await sampleInput();
    fs.mkdirSync(cacheDir(), { recursive: true });
    fs.writeFileSync(path.join(cacheDir(), "index.json"), "{not json");
    const r = compile(input, makeFakeAdapter());
    const index = JSON.parse(fs.readFileSync(path.join(cacheDir(), "index.json"), "utf8"));
    expect(Object.keys(index)).toEqual([r.key]);
    expect(index[r.key].digest).toBe(treeHash(walkTree(r.artifactDir)));
    expect(Number.isNaN(Date.parse(index[r.key].lastUsed))).toBe(false);
    expect(fs.readdirSync(cacheDir()).filter((n) => n.startsWith("index.json") && n !== "index.json")).toEqual([]);
  });
});

describe("cache location (D7)", () => {
  useTempHome();
  // useTempHome restores STRONGSUIT_HOME and STRONGSUIT_CACHE.
  const xdg = process.env.XDG_CACHE_HOME;
  afterEach(() => {
    if (xdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = xdg;
  });

  it("cache dir follows STRONGSUIT_CACHE, then STRONGSUIT_HOME, then XDG", () => {
    const home = strongsuitHome();
    process.env.STRONGSUIT_CACHE = path.join("rel", "c");
    process.env.XDG_CACHE_HOME = path.join(home, "xdg");
    expect(strongsuitCache()).toBe(path.resolve("rel", "c"));
    expect(cacheDir()).toBe(path.join(path.resolve("rel", "c"), "artifacts"));
    expect(depsDir()).toBe(path.join(path.resolve("rel", "c"), "deps"));

    delete process.env.STRONGSUIT_CACHE;
    expect(strongsuitCache()).toBe(path.join(home, "cache"));

    const saved = process.env.STRONGSUIT_HOME;
    delete process.env.STRONGSUIT_HOME;
    try {
      expect(strongsuitCache()).toBe(path.join(home, "xdg", "strongsuit"));
      delete process.env.XDG_CACHE_HOME;
      expect(strongsuitCache()).toBe(path.join(os.homedir(), ".cache", "strongsuit"));
    } finally {
      process.env.STRONGSUIT_HOME = saved;
    }
  });

  it("index.json with lastUsed sits beside the artifacts, never inside one", async () => {
    const r = compile(await sampleInput(), makeFakeAdapter());
    expect(cacheDir()).toBe(path.join(strongsuitCache(), "artifacts"));
    expect(path.dirname(r.artifactDir)).toBe(path.join(cacheDir(), r.key));
    const index = JSON.parse(fs.readFileSync(path.join(cacheDir(), "index.json"), "utf8"));
    expect(Object.keys(index[r.key]).sort()).toEqual(["digest", "lastUsed"]);
    const inside = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? inside(path.join(dir, e.name)) : [e.name]));
    expect(inside(path.join(cacheDir(), r.key)).filter((n) => n.includes("index") || n.includes("lastUsed"))).toEqual([]);
  });
});

describe("compile across processes", () => {
  useTempHome();

  function startWorker(inputFile: string): ChildProcess {
    return fork(WORKER, [inputFile], {
      execPath: process.execPath,
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
  }

  function nextMessage(child: ChildProcess, match: (m: unknown) => boolean): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const onMsg = (m: unknown) => {
        if (!match(m)) return;
        child.off("message", onMsg);
        child.off("exit", onExit);
        resolve(m);
      };
      const onExit = (code: number | null) => reject(new Error(`worker exited (${code}) early`));
      child.on("message", onMsg);
      child.once("exit", onExit);
    });
  }

  it("two compiles of one key: both succeed, one entry", async () => {
    const input = await sampleInput();
    const inputFile = path.join(strongsuitHome(), "input.json");
    fs.writeFileSync(inputFile, JSON.stringify(input));
    const workers = [startWorker(inputFile), startWorker(inputFile)];
    await Promise.all(workers.map((w) => nextMessage(w, (m) => m === "ready")));
    const replies = workers.map((w) => nextMessage(w, (m) => typeof m === "object" && m !== null && "ok" in m));
    for (const w of workers) w.send("start");
    const out = (await Promise.all(replies)) as { ok: boolean; result?: CompileResult; error?: string }[];
    expect(out.map((o) => o.error)).toEqual([undefined, undefined]);
    const [a, b] = out.map((o) => o.result!);
    const { reused: ra, ...restA } = a;
    const { reused: rb, ...restB } = b;
    expect(restA).toEqual(restB);
    expect([ra, rb].sort()).toEqual([false, true]);
    expect(keyNames()).toEqual([input.hash]);
    expect(badNames()).toEqual([]);
    expect(tmpNames()).toEqual([]);
  }, 30_000);
});
