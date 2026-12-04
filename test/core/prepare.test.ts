import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheDir, depsDir, lockFilePath, snapshotsDir, stagingDir } from "../../src/core/home.js";
import { LockUnreadableError, readLockV2, type LockFileV2, type SuitLock } from "../../src/core/lock.js";
import { prepare, type PrepareInput } from "../../src/core/prepare.js";
import { reviewSuit } from "../../src/core/review/review-suit.js";
import { reviewState } from "../../src/core/review/state.js";
import { SnapshotTamperError } from "../../src/core/snapshot.js";
import { suitFile } from "../../src/core/suits.js";
import { defaultResolver } from "../../src/core/deps/resolve.js";
import { fakeResolver, makeFakeAdapter, makeWritableRecursive, preparedWith, reviewedLocal, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

const home = useTempHome();
const base = () => ({ adapter: makeFakeAdapter(), args: [] as string[], resume: false, cwd: home(), flags: {}, resolver: fakeResolver });

const q = (s: string): string => JSON.stringify(s);

function lockEntry(name: string): SuitLock {
  const read = readLockV2();
  if (read.state !== "ok") throw new Error(`lock is ${read.state}`);
  return read.lock.suits[name];
}

/** Appends to the prefetched copy of `owner`'s first package. */
function tamperCopy(suit: string, owner: (o: string) => boolean): string {
  const dep = lockEntry(suit).deps.find((d) => owner(d.owner) && d.artifact !== undefined)!;
  const dir = path.join(depsDir(), dep.artifact!.id);
  makeWritableRecursive(dir);
  fs.appendFileSync(path.join(dir, dep.artifact!.entry), "x");
  return dep.owner;
}

/** Every path under the home except `cache/` and `staging/`, with file bytes. */
function persistentOutsideCache(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (r === "cache" || r === "staging") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        out.push(`${r}/`);
        walk(p, r);
      } else if (e.isSymbolicLink()) out.push(`${r} -> ${fs.readlinkSync(p)}`);
      else out.push(`${r} ${fs.readFileSync(p).toString("base64")}`);
    }
  };
  walk(root, "");
  return out;
}

/** A per-test dir outside the strongsuit home, for host programs and scripts. */
let scratch: string | undefined;
const outside = (): string => (scratch ??= fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-prep-"))));
afterEach(() => {
  if (scratch !== undefined) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function program(at: string): string {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, "#!/bin/sh\n");
  fs.chmodSync(at, 0o755);
  return at;
}

/** `bin/tool` → `v1`, a host program outside the home reached through a link. */
function linkedTool(): { link: string; v1: string; repoint(): void } {
  const v1 = program(path.join(outside(), "v1", "tool"));
  const v2 = program(path.join(outside(), "v2", "tool"));
  const link = path.join(outside(), "bin", "tool");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(v1, link);
  return {
    link,
    v1,
    repoint() {
      fs.unlinkSync(link);
      fs.symlinkSync(v2, link);
    },
  };
}

/** The real resolver on `pathEnv`, with no runner or network. */
function pathResolver(pathEnv: string) {
  return defaultResolver({
    pathEnv,
    run: () => {
      throw new Error("runs nothing");
    },
    fetch: async () => {
      throw new Error("fetches nothing");
    },
  });
}

describe("prepare", () => {
  it("compiles the reviewed layers with each layer's marker, the model and skipped surfaces", async () => {
    writeLibraryFile("agents", "a", { "a.md": "---\nname: a\ndescription: d\n---\n" });
    await reviewedLocal("base", "skills: [b]\nmodel: fast\n", { b: "BASE-MARK" });
    await reviewedLocal("review", "extends: base\nagents: [a]\n", {}); // agents unsupported by the adapter caps below
    const adapter = makeFakeAdapter({ caps: { interactive: { surfaces: { agents: { supported: false, visibility: "exclusive", swap: "restart" } } } } });
    const r = await prepare({ ...base(), adapter, spec: "review" });
    if (!r.ok) throw new Error(r.details.join());
    expect(fs.readFileSync(path.join(r.compiled.artifactDir, "skills/b/SKILL.md"), "utf8")).toContain("BASE-MARK");
    expect(fs.readFileSync(path.join(r.compiled.artifactDir, "model.txt"), "utf8")).toBe("fake-fast");
    expect(r.input.skipped.map((s) => s.key)).toEqual(["agents:a"]);
    expect(r.input.suit.resolved.layers).toEqual(["base", "review"]);
    expect(r.cost.breakdown.skills).toBeGreaterThan(0);
  });

  it("lists unreviewed ancestors too, and compiles nothing", async () => {
    writeSuit("base", "version: 2\nname: base\n");
    writeSuit("review", "version: 2\nname: review\nextends: base\n");
    const a = makeFakeAdapter();
    expect(await prepare({ ...base(), adapter: a, spec: "review" })).toEqual({
      ok: false,
      reason: "needs-review",
      details: ["review", "base"],
      suits: ["review", "base"],
    });
    expect(a.calls.compile + a.calls.validate).toBe(0);
  });

  it("walks a reviewed layer's extends into unreviewed ones; a live read failure names the layer and the error", async () => {
    writeSuit("mid", "version: 2\nname: mid\nextends: low\n");
    await reviewedLocal("top", "extends: mid\n", {});
    const a = makeFakeAdapter();
    const r = await prepare({ ...base(), adapter: a, spec: "top" });
    expect(r).toMatchObject({ ok: false, reason: "needs-review" });
    const details = (r as { details: string[] }).details;
    expect(details[0]).toBe("mid");
    expect(details).toHaveLength(2);
    expect(details[1]).toMatch(/^low: /);
    expect((r as { suits: string[] }).suits).toEqual(["mid", "low"]);
    expect(a.calls.assess + a.calls.compile).toBe(0);
  });

  it("needs-review names the suits to review", async () => {
    writeSuit("base", "version: 2\nname: base\n");
    await reviewedLocal("top", "extends: base\n", {});
    const r = await prepare({ ...base(), spec: "top" });
    expect(r).toEqual({ ok: false, reason: "needs-review", details: ["base"], suits: ["base"] });
  });

  it("a refused server stays off through a second review and launch", async () => {
    await reviewedLocal("rs", "mcp:\n  y: {command: node}\n", {});
    writeSuit("rs", "version: 2\nname: rs\nmcp:\n  x: {command: node}\n  y: {command: node}\n");
    const no = vi.fn(async () => false);
    const opts = { interactive: true, confirmBatch: no, print: () => {}, resolver: fakeResolver };
    await reviewSuit("rs", opts);
    expect(lockEntry("rs").items["mcp:x"].via).toBe("refused");
    expect((await reviewSuit("rs", opts)).state).toBe("current");
    expect(no).toHaveBeenCalledTimes(1);
    const r = await prepare({ ...base(), spec: "rs" });
    if (!r.ok) throw new Error(r.details.join());
    expect(Object.keys(r.input.launch)).toEqual(["mcp:y"]);
    expect(r.warnings).toEqual([]);
  });

  it("uses reviewed bytes after a library edit, and warns (Review Focus 5)", async () => {
    const { roots } = await reviewedLocal("t", "skills: [s]\n", { s: "reviewed" });
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "injected");
    const r = await prepare({ ...base(), spec: "t" });
    if (!r.ok) throw new Error();
    expect(fs.readFileSync(path.join(r.compiled.artifactDir, "skills/s/SKILL.md"), "utf8")).toBe("reviewed");
    expect(r.warnings).toContain("t: changed since review (skills:s); using the reviewed snapshot");
  });

  it("drift lists changed, added, removed and unreadable keys (C19)", async () => {
    await reviewedLocal("d", "skills: [s]\n", { s: "x" });
    writeLibraryFile("skills", "t", { "SKILL.md": "t" });
    writeSuit("d", "version: 2\nname: d\nskills: [t]\n");
    const st = await reviewState("d", readLockV2(), fakeResolver);
    expect(st.state).toBe("drifted");
    const keys = [...st.changed, ...st.added, ...st.removed, ...st.unreadable];
    expect(keys).toEqual(expect.arrayContaining(["skills:t", "skills:s"]));
    const r = await prepare({ ...base(), spec: "d" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.warnings).toContain(`d: changed since review (${keys.join(", ")}); using the reviewed snapshot`);
    expect(Object.keys(r.input.suit.trees)).toEqual(["skills:s"]);
  });

  it("an unavailable live suit warns with its unreadable entry and still builds from the snapshot (C19)", async () => {
    await reviewedLocal("bad", "skills: [s]\n", { s: "x" });
    writeSuit("bad", "version: 2\nname: bad\nskills: [\n");
    const st = await reviewState("bad", readLockV2(), fakeResolver);
    expect(st.state).toBe("unavailable");
    const r = await prepare({ ...base(), spec: "bad" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.warnings).toContain(`bad: changed since review (${st.unreadable.join(", ")}); using the reviewed snapshot`);
    expect(st.unreadable[0]).toMatch(/^manifest: /);
  });

  it("writes nothing persistent outside the cache dir, and leaves no stage behind (C18)", async () => {
    const { roots } = await reviewedLocal("w", "skills: [s]\nmcp:\n  a: {command: npx, args: [foo@1.2.3]}\n  b: {command: jq}\n", { s: "x" });
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "edited"); // drift: reviewState stages the live suit
    const before = persistentOutsideCache(home());
    const stagedBefore = fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : [];
    const r = await prepare({ ...base(), spec: "w" });
    if (!r.ok) throw new Error(r.details.join());
    expect(persistentOutsideCache(home())).toEqual(before);
    expect(fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : []).toEqual(stagedBefore);
    expect(r.compiled.artifactDir.startsWith(cacheDir() + path.sep)).toBe(true);
  });

  it("blocks before compiling; consent with the returned digest proceeds", async () => {
    await reviewedLocal("ro", "permissions: {filesystem: read-only}\n", {}, { interactive: true, confirm: async () => true });
    const adapter = makeFakeAdapter({ caps: { interactive: { permissions: { filesystem: [] } } } });
    const blocked = await prepare({ ...base(), adapter, spec: "ro" });
    expect(blocked).toMatchObject({ ok: false, reason: "blocked" });
    expect(adapter.calls.compile).toBe(0);
    expect(adapter.calls.validate).toBe(0);
    const ok = await prepare({ ...base(), adapter, spec: "ro", flags: { degradedConsent: (blocked as { lossDigest: string }).lossDigest } });
    expect(ok.ok).toBe(true);
    expect(adapter.calls.compile).toBe(1);
  });

  it("a changed dependency copy turns only its server off; the suit still launches (Q1)", async () => {
    await reviewedLocal("dp", "mcp:\n  a: {command: npx, args: [foo@1.2.3]}\n  b: {command: jq}\n", {});
    const dep = (readLockV2() as { lock: LockFileV2 }).lock.suits.dp.deps.find((d) => d.owner === "mcp:a")!;
    const dir = path.join(depsDir(), dep.artifact!.id);
    makeWritableRecursive(dir);
    fs.appendFileSync(path.join(dir, dep.artifact!.entry), "x");
    const r = await prepare({ ...base(), spec: "dp" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.skipped.map((s) => s.key)).toEqual(["mcp:a"]);
    expect(Object.keys(r.input.launch)).toEqual(["mcp:b"]);
    expect(r.warnings).toContain("mcp:a: dependency copy missing or changed; run suit review");
    expect((await prepare({ ...base(), spec: "dp", flags: { strict: true } })).ok).toBe(false);
  });

  it("a missing dependency copy turns its server off too, and --strict blocks without compiling", async () => {
    await reviewedLocal("dm", "mcp:\n  a: {command: npx, args: [foo@1.2.3]}\n", {});
    const dep = lockEntry("dm").deps.find((d) => d.owner === "mcp:a")!;
    const dir = path.join(depsDir(), dep.artifact!.id);
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    const r = await prepare({ ...base(), spec: "dm" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.skipped).toEqual([{ key: "mcp:a", reason: "dependency copy missing or changed; run suit review" }]);
    expect(r.input.launch).toEqual({});
    const a = makeFakeAdapter();
    expect(await prepare({ ...base(), adapter: a, spec: "dm", flags: { strict: true } })).toMatchObject({
      ok: false,
      reason: "blocked",
      details: expect.arrayContaining(["mcp:a: dependency copy missing or changed; run suit review"]),
    });
    expect(a.calls.compile).toBe(0);
  });

  it("a required hook with a changed copy blocks", async () => {
    await reviewedLocal("rh", "hooks:\n  - event: stop\n    command: npx foo@1.2.3\n", {});
    const owner = tamperCopy("rh", (o) => o.startsWith("hook:"));
    const a = makeFakeAdapter();
    const r = await prepare({ ...base(), adapter: a, spec: "rh" });
    expect(r).toMatchObject({ ok: false, reason: "blocked" });
    expect((r as { details: string[] }).details).toContain(`${owner}: dependency copy missing or changed; run suit review`);
    expect(a.calls.compile).toBe(0);
    // Consent never waives it: it is not a waivable loss.
    expect((r as { lossDigest?: string }).lossDigest).toBeUndefined();
  });

  it("an optional hook with a changed copy is turned off with a warning", async () => {
    await reviewedLocal("oh", "hooks:\n  - event: stop\n    command: npx foo@1.2.3\n    optional: true\n", {});
    const owner = tamperCopy("oh", (o) => o.startsWith("hook:"));
    const r = await prepare({ ...base(), spec: "oh" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.skipped.map((s) => s.key)).toEqual([owner]);
    expect(r.input.launch).toEqual({});
    expect(r.warnings).toContain(`${owner}: dependency copy missing or changed; run suit review`);
  });

  it.skipIf(process.platform === "win32")("a host program whose path now resolves elsewhere turns its owner off; a required hook blocks", async () => {
    const tool = linkedTool();
    await reviewedLocal("hp", `mcp:\n  a:\n    command: ${q(tool.link)}\n  b: {command: jq}\n`, {});
    await reviewedLocal("hr", `hooks:\n  - event: stop\n    command: ${q(`${tool.link} --x`)}\n`, {});
    const same = await prepare({ ...base(), spec: "hp" });
    if (!same.ok) throw new Error(same.details.join());
    expect(same.input.launch["mcp:a"]).toEqual({ command: tool.link, args: [] });
    expect((await prepare({ ...base(), spec: "hr" })).ok).toBe(true);

    tool.repoint();
    const r = await prepare({ ...base(), spec: "hp" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.skipped.map((s) => s.key)).toEqual(["mcp:a"]);
    expect(Object.keys(r.input.launch)).toEqual(["mcp:b"]);
    expect(r.warnings).toContain(`mcp:a: program '${tool.link}' changed since review; run suit review`);

    const a = makeFakeAdapter();
    const hookKey = lockEntry("hr").deps[0].owner;
    expect(await prepare({ ...base(), adapter: a, spec: "hr" })).toMatchObject({
      ok: false,
      reason: "blocked",
      details: expect.arrayContaining([`${hookKey}: program '${tool.link}' changed since review; run suit review`]),
    });
    expect(a.calls.compile).toBe(0);
  });

  it.skipIf(process.platform === "win32")("a script outside the suit tree isn't pinned: editing it after review leaves its server on (D5)", async () => {
    const script = path.join(outside(), "server.js");
    fs.writeFileSync(script, "// reviewed\n");
    await reviewedLocal("sc", `mcp:\n  s:\n    command: node\n    args: [${q(script)}]\n`, {});
    const same = await prepare({ ...base(), spec: "sc" });
    if (!same.ok) throw new Error(same.details.join());
    expect(Object.keys(same.input.launch)).toEqual(["mcp:s"]);

    fs.writeFileSync(script, "// injected\n");
    const r = await prepare({ ...base(), spec: "sc" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.skipped).toEqual([]);
    expect(Object.keys(r.input.launch)).toEqual(["mcp:s"]);
    expect(r.warnings.join("\n")).not.toContain("changed since review");
  });

  it("launch and resume capabilities differ", async () => {
    await reviewedLocal("hk", "hooks:\n  - event: stop\n    command: jq .\n", {});
    const adapter = makeFakeAdapter({ caps: { resume: { surfaces: { hooks: { supported: false } } } } });
    const interactive = await prepare({ ...base(), adapter, spec: "hk" });
    if (!interactive.ok) throw new Error(interactive.details.join());
    expect(Object.keys(interactive.input.launch)).toHaveLength(1);
    expect(adapter.calls.compile).toBe(1);
    const resume = await prepare({ ...base(), adapter, spec: "hk", resume: true });
    expect(resume).toMatchObject({ ok: false, reason: "blocked", details: [expect.stringMatching(/^required hook hook:.* can't run on claude: hooks aren't supported$/)] });
    expect(typeof (resume as { lossDigest?: string }).lossDigest).toBe("string");
    expect(adapter.calls.compile).toBe(1);
  });

  it("throws on an unreadable lock and on a tampered snapshot", async () => {
    await reviewedLocal("ts", "skills: [s]\n", { s: "x" });
    const ref = lockEntry("ts").snapshot!;
    const dir = path.join(snapshotsDir(), ref.suit, ref.id);
    const find = (d: string): string => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          const hit = find(p);
          if (hit !== "") return hit;
        } else if (e.name === "SKILL.md") return p;
      }
      return "";
    };
    const file = find(dir);
    expect(file).not.toBe("");
    makeWritableRecursive(dir);
    fs.writeFileSync(file, "tampered");
    const a = makeFakeAdapter();
    await expect(prepare({ ...base(), adapter: a, spec: "ts" })).rejects.toBeInstanceOf(SnapshotTamperError);
    expect(a.calls.compile).toBe(0);

    fs.writeFileSync(lockFilePath(), "{ not json");
    await expect(prepare({ ...base(), adapter: a, spec: "ts" })).rejects.toBeInstanceOf(LockUnreadableError);
    expect(a.calls.compile).toBe(0);
  });

  it("untested version: native passes with a note; a schema probe needs --allow-untested; a validation failure is invalid", async () => {
    await reviewedLocal("u", "skills: [s]\n", { s: "x" });

    const native = makeFakeAdapter({ tested: false });
    const r1 = await prepare({ ...base(), adapter: native, spec: "u" });
    if (!r1.ok) throw new Error(r1.details.join());
    expect(r1.notes.map((n) => n.message)).toContain("not yet tested on v9.9.9");

    const probe = makeFakeAdapter({ tested: false, validation: { kind: "schema-probe", ok: true, messages: [] } });
    expect(await prepare({ ...base(), adapter: probe, spec: "u" })).toEqual({
      ok: false,
      reason: "blocked",
      details: ["v9.9.9 is untested and has no native validator; pass --allow-untested"],
    });
    expect(probe.calls.compile + probe.calls.validate).toBe(0);
    const allowed = await prepare({ ...base(), adapter: probe, spec: "u", flags: { allowUntested: true } });
    expect(allowed.ok).toBe(true);

    const failing = makeFakeAdapter({ tested: false, validation: { kind: "native", ok: false, messages: ["bad config"] } });
    expect(await prepare({ ...base(), adapter: failing, spec: "u" })).toEqual({ ok: false, reason: "invalid", details: ["bad config"] });
    expect(failing.calls.validate).toBe(1);

    // A validator other than the one the probe reported fails closed, tested or not.
    const mismatch = makeFakeAdapter({ validator: "native", validation: { kind: "schema-probe", ok: true, messages: [] } });
    expect(await prepare({ ...base(), adapter: mismatch, spec: "u" })).toEqual({
      ok: false,
      reason: "blocked",
      details: ["claude validated with a schema-probe validator, but its probe reported native"],
    });

    // A tested version adds no note.
    const tested = await prepare({ ...base(), spec: "u" });
    if (!tested.ok) throw new Error(tested.details.join());
    expect(tested.notes).toEqual([]);
  });

  it("an invalid spec, a layer conflict and a strict model error are invalid", async () => {
    expect(await prepare({ ...base(), spec: "a++b" })).toMatchObject({ ok: false, reason: "invalid" });

    await reviewedLocal("m", "model: other-model\n", {});
    const warned = await prepare({ ...base(), spec: "m" });
    if (!warned.ok) throw new Error(warned.details.join());
    expect(warned.warnings).toContain(`${suitFile("m")}: 'other-model' is not a claude model; skipped`);
    expect(fs.readFileSync(path.join(warned.compiled.artifactDir, "model.txt"), "utf8")).toBe("");
    const a = makeFakeAdapter();
    expect(await prepare({ ...base(), adapter: a, spec: "m", flags: { strict: true } })).toEqual({
      ok: false,
      reason: "invalid",
      details: [`${suitFile("m")}: 'other-model' is not a claude model; skipped`],
    });
    expect(a.calls.compile).toBe(0);

    await reviewedLocal("xa", "x-claude: {k: 1}\n", {});
    await reviewedLocal("xb", "x-claude: {k: 2}\n", {});
    expect(await prepare({ ...base(), spec: "xa+xb" })).toMatchObject({ ok: false, reason: "invalid", details: [expect.stringContaining("x-claude.k")] });
  });

  it("parses the caller's args once: kept args reach the result, never the compile input or its key", async () => {
    await reviewedLocal("la", "skills: [s]\n", { s: "x" });
    const plain = await prepare({ ...base(), spec: "la" });
    const r = await prepare({ ...base(), spec: "la", args: ["--b", "--a"] } satisfies PrepareInput);
    if (!r.ok || !plain.ok) throw new Error("not ok");
    expect(r.parsed).toEqual({ refused: [], kept: ["--b", "--a"], headless: false });
    expect(r.probe).toMatchObject({ binary: "fake", version: "9.9.9" });
    expect(r.compiled.args).toEqual(plain.compiled.args);
    expect(r.input.hash).toBe(plain.input.hash);
    expect(r.input.entryPoint).toBe("interactive");
  });

  it("a refused argument blocks before inventory; a headless parse selects the headless entry", async () => {
    await reviewedLocal("ra", "skills: [s]\n", { s: "x" });
    const refusing = makeFakeAdapter({ parsed: { refused: [{ arg: "--bare", message: "--bare drops the suit; remove it" }], kept: [], headless: false } });
    const inventory = vi.spyOn(refusing, "inventory");
    const probe = vi.spyOn(refusing, "probe");
    expect(await prepare({ ...base(), adapter: refusing, spec: "ra", args: ["--bare"] })).toEqual({
      ok: false,
      reason: "blocked",
      details: ["--bare drops the suit; remove it"],
    });
    expect(inventory).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(refusing.calls).toEqual({ compile: 0, validate: 0, assess: 0 });
    // Before anything else: even an unreadable lock isn't read.
    fs.writeFileSync(lockFilePath(), "{ not json");
    expect(await prepare({ ...base(), adapter: refusing, spec: "ra" })).toMatchObject({ ok: false, reason: "blocked" });
  });

  it("the entry point comes from the parse: headless wins over resume, then resume, else interactive", async () => {
    await reviewedLocal("hl", "skills: [s]\n", { s: "x" });
    const headless = makeFakeAdapter({ parsed: { refused: [], kept: ["-p", "hi"], headless: true }, caps: { headless: { hide: { strictMcp: false } } } });
    const inventory = vi.spyOn(headless, "inventory");
    const r = await prepare({ ...base(), adapter: headless, spec: "hl", args: ["-p", "hi"], resume: true });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.entryPoint).toBe("headless");
    expect(r.input.caps).toEqual(r.probe.capabilities.headless);
    expect(r.input.caps.hide.strictMcp).toBe(false);
    expect(inventory).toHaveBeenCalledWith("headless", home(), ["s"]);
    const resumed = await prepare({ ...base(), spec: "hl", resume: true });
    if (!resumed.ok) throw new Error(resumed.details.join());
    expect(resumed.input.entryPoint).toBe("resume");
  });

  it("caps reach CompileInput and change its hash", async () => {
    const one = await preparedWith(makeFakeAdapter(), { cp: { yaml: "skills: [s]\n", skills: { s: "x" } } }, "cp");
    const two = await prepare({ ...base(), adapter: makeFakeAdapter({ caps: { interactive: { hide: { strictMcp: false } } } }), spec: "cp" });
    if (!one.ok || !two.ok) throw new Error("not ok");
    expect(one.input.caps).toEqual(one.probe.capabilities.interactive);
    expect(one.input.caps.hide.strictMcp).toBe(true);
    expect(two.input.caps.hide.strictMcp).toBe(false);
    expect(one.input.harnessBinary).toBe("fake");
    expect(two.input.hash).not.toBe(one.input.hash);
    expect(two.compiled.key).not.toBe(one.compiled.key);
  });

  it("an empty suit whose notice can't append blocks before compile", async () => {
    const onCompile = vi.fn();
    const r = await preparedWith(makeFakeAdapter({ caps: { interactive: { rulesMode: "unsupported" } }, onCompile }), { e: { yaml: "", skills: {} } }, "e");
    expect(r).toMatchObject({ ok: false, reason: "blocked" });
    expect(onCompile).not.toHaveBeenCalled();
    // Not waivable: no digest is offered.
    expect(r).not.toHaveProperty("lossDigest");
  });

  it("own config is listed in the report, never blocks, even with --strict", async () => {
    const ambient = { items: [{ surface: "hooks" as const, name: "npx-guard", source: "~/.claude/settings.json", executable: true, hideable: false, builtin: false }], hash: "h" };
    const r = await preparedWith(makeFakeAdapter({ ambient }), { oc: { yaml: "", skills: {} } }, "oc", { flags: { strict: true } });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.support.listed).toEqual([{ code: "own-config", message: "also active from your claude config: hooks: 'npx-guard'" }]);
    expect(r.warnings).toEqual([]);
  });
  it.skipIf(process.platform === "win32")("a host program is re-checked by its launch path: another PATH changes nothing; a re-pointed link turns it off (Q2)", async () => {
    const tool = linkedTool();
    const other = program(path.join(outside(), "other", "tool"));
    const atReview = pathResolver(path.dirname(tool.link));
    await reviewedLocal("pa", "mcp:\n  a: {command: tool}\n", {}, { resolver: atReview });
    await reviewedLocal("pr", "hooks:\n  - event: stop\n    command: tool --x\n", {}, { resolver: atReview });
    expect(lockEntry("pa").deps[0]).toMatchObject({ kind: "host", spec: "tool", launchPath: tool.link, resolvedPath: tool.v1 });

    for (const pathEnv of [path.dirname(other), ""]) {
      const r = await prepare({ ...base(), spec: "pa", resolver: pathResolver(pathEnv) });
      if (!r.ok) throw new Error(r.details.join());
      expect(r.input.skipped).toEqual([]);
      expect(r.input.launch["mcp:a"]).toEqual({ command: tool.link, args: [] });
      expect((await prepare({ ...base(), spec: "pr", resolver: pathResolver(pathEnv) })).ok).toBe(true);
    }

    tool.repoint();
    const off = await prepare({ ...base(), spec: "pa", resolver: pathResolver(path.dirname(tool.link)) });
    if (!off.ok) throw new Error(off.details.join());
    expect(off.input.skipped.map((s) => s.key)).toEqual(["mcp:a"]);
    expect(off.warnings).toContain("mcp:a: program 'tool' changed since review; run suit review");
    const hookKey = lockEntry("pr").deps[0].owner;
    const a = makeFakeAdapter();
    expect(await prepare({ ...base(), adapter: a, spec: "pr", resolver: pathResolver(path.dirname(tool.link)) })).toEqual({
      ok: false,
      reason: "blocked",
      details: [`${hookKey}: program 'tool' changed since review; run suit review`],
    });
    expect(a.calls.compile).toBe(0);
  });

  it("assessment and consent cover only what launches; a dependency block returns no digest", async () => {
    // A waivable loss plus a server whose copy fails: the digest is the loss's alone, and consent proceeds.
    await reviewedLocal("cm", "permissions: {filesystem: read-only}\nmcp:\n  a: {command: npx, args: [foo@1.2.3]}\n", {});
    const caps = { interactive: { permissions: { filesystem: [] } } };
    const clean = await prepare({ ...base(), adapter: makeFakeAdapter({ caps }), spec: "cm" });
    const digest = (clean as { lossDigest: string }).lossDigest;
    expect(typeof digest).toBe("string");
    tamperCopy("cm", (o) => o === "mcp:a");
    const blocked = await prepare({ ...base(), adapter: makeFakeAdapter({ caps }), spec: "cm" });
    expect(blocked).toMatchObject({ ok: false, reason: "blocked", lossDigest: digest });
    const ok = await prepare({ ...base(), adapter: makeFakeAdapter({ caps }), spec: "cm", flags: { degradedConsent: digest } });
    if (!ok.ok) throw new Error(ok.details.join());
    expect(ok.input.skipped).toEqual([{ key: "mcp:a", reason: "dependency copy missing or changed; run suit review" }]);
    expect(ok.input.launch).toEqual({});

    // An optional hook turned off is not also assessed: one skipped entry, with the dependency reason.
    await reviewedLocal("co", "hooks:\n  - event: stop\n    command: npx bar@1.2.3\n    optional: true\n", {});
    const optional = tamperCopy("co", (o) => o.startsWith("hook:"));
    const noHooks = makeFakeAdapter({ caps: { interactive: { surfaces: { hooks: { supported: false } } } } });
    const r = await prepare({ ...base(), adapter: noHooks, spec: "co" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.skipped).toEqual([{ key: optional, reason: "dependency copy missing or changed; run suit review" }]);

    // A required hook turned off by its dependency blocks on its own: no unsupported-hook loss, no digest.
    await reviewedLocal("cr", "hooks:\n  - event: stop\n    command: npx baz@1.2.3\n", {});
    const required = tamperCopy("cr", (o) => o.startsWith("hook:"));
    const rb = await prepare({ ...base(), adapter: noHooks, spec: "cr" });
    expect(rb).toEqual({ ok: false, reason: "blocked", details: [`${required}: dependency copy missing or changed; run suit review`] });

    // A dependency block alongside a waivable loss: no digest, because consent can't unblock it.
    await reviewedLocal("cb", "permissions: {filesystem: read-only}\nhooks:\n  - event: stop\n    command: npx qux@1.2.3\n", {});
    const hb = tamperCopy("cb", (o) => o.startsWith("hook:"));
    const both = await prepare({ ...base(), adapter: makeFakeAdapter({ caps }), spec: "cb", flags: { degradedConsent: digest } });
    expect(both).toMatchObject({ ok: false, reason: "blocked" });
    expect((both as { details: string[] }).details).toContain(`${hb}: dependency copy missing or changed; run suit review`);
    expect(both).not.toHaveProperty("lossDigest");
  });

  it("a relative MCP cwd is held inactive at review; prepare launches the rest (I2)", async () => {
    const { outcome } = await reviewedLocal("rc", "mcp:\n  rel: {command: jq, cwd: rel/dir}\n  ok: {command: jq}\n", {});
    expect(outcome.inactive).toEqual([{ key: "mcp:rel", reason: "cwd 'rel/dir' must be absolute" }]);
    const r = await prepare({ ...base(), spec: "rc" });
    if (!r.ok) throw new Error(r.details.join());
    expect(Object.keys(r.input.launch)).toEqual(["mcp:ok"]);
    expect(Object.keys(r.input.suit.resolved.manifest.mcp)).toEqual(["ok"]);
  });

  it("compiled output carrying a token is an invalid result naming where, never a throw (I1)", async () => {
    await reviewedLocal("lk", "skills: [s]\n", { s: "x" });
    const token = `ghp_${"y".repeat(36)}`;
    const r = await prepare({ ...base(), adapter: makeFakeAdapter({ leak: { into: "file", token } }), spec: "lk" });
    expect(r).toMatchObject({ ok: false, reason: "invalid" });
    const details = (r as { details: string[] }).details;
    expect(details.join("\n")).toContain("file leak.txt");
    expect(details.join("\n")).not.toContain(token);
  });
});
