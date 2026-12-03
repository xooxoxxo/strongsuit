import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cacheDir, depsDir, lockFilePath, snapshotsDir, stagingDir } from "../../src/core/home.js";
import { LockUnreadableError, readLockV2, type LockFileV2, type SuitLock } from "../../src/core/lock.js";
import { prepare, type PrepareInput } from "../../src/core/prepare.js";
import { reviewState } from "../../src/core/review/state.js";
import { SnapshotTamperError } from "../../src/core/snapshot.js";
import { suitFile } from "../../src/core/suits.js";
import { fakeResolver, makeFakeAdapter, makeWritableRecursive, reviewedLocal, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

const home = useTempHome();
const base = () => ({ adapter: makeFakeAdapter(), entryPoint: "interactive" as const, cwd: home(), launchArgs: [], passthrough: [], flags: {}, resolver: fakeResolver });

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
function linkedTool(): { link: string; repoint(): void } {
  const v1 = program(path.join(outside(), "v1", "tool"));
  const v2 = program(path.join(outside(), "v2", "tool"));
  const link = path.join(outside(), "bin", "tool");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(v1, link);
  return {
    link,
    repoint() {
      fs.unlinkSync(link);
      fs.symlinkSync(v2, link);
    },
  };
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
    expect(await prepare({ ...base(), adapter: a, spec: "review" })).toEqual({ ok: false, reason: "needs-review", details: ["review", "base"] });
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
    expect(a.calls.assess + a.calls.compile).toBe(0);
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
    const adapter = makeFakeAdapter({ caps: { interactive: { permissions: { filesystem: { mcp: [] } } } } });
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

  it.skipIf(process.platform === "win32")("a script outside the suit tree that changed since review turns its server off (Q2)", async () => {
    const script = path.join(outside(), "server.js");
    fs.writeFileSync(script, "// reviewed\n");
    await reviewedLocal("sc", `mcp:\n  s:\n    command: node\n    args: [${q(script)}]\n`, {});
    const same = await prepare({ ...base(), spec: "sc" });
    if (!same.ok) throw new Error(same.details.join());
    expect(Object.keys(same.input.launch)).toEqual(["mcp:s"]);

    fs.writeFileSync(script, "// injected\n");
    const r = await prepare({ ...base(), spec: "sc" });
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.skipped.map((s) => s.key)).toEqual(["mcp:s"]);
    expect(r.warnings).toContain(`mcp:s: script '${script}' changed since review; run suit review`);
  });

  it("launch and resume capabilities differ", async () => {
    await reviewedLocal("hk", "hooks:\n  - event: stop\n    command: jq .\n", {});
    const adapter = makeFakeAdapter({ caps: { resume: { surfaces: { hooks: { supported: false } } } } });
    const interactive = await prepare({ ...base(), adapter, spec: "hk" });
    if (!interactive.ok) throw new Error(interactive.details.join());
    expect(Object.keys(interactive.input.launch)).toHaveLength(1);
    expect(adapter.calls.compile).toBe(1);
    const resume = await prepare({ ...base(), adapter, spec: "hk", entryPoint: "resume" });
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
    const allowed = await prepare({ ...base(), adapter: probe, spec: "u", flags: { allowUntested: true } });
    expect(allowed.ok).toBe(true);

    const failing = makeFakeAdapter({ tested: false, validation: { kind: "native", ok: false, messages: ["bad config"] } });
    expect(await prepare({ ...base(), adapter: failing, spec: "u" })).toEqual({ ok: false, reason: "invalid", details: ["bad config"] });
    expect(failing.calls.validate).toBe(1);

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

  it("passes launch arguments through in order", async () => {
    await reviewedLocal("la", "skills: [s]\n", { s: "x" });
    const r = await prepare({ ...base(), spec: "la", launchArgs: ["--b", "--a"] } satisfies PrepareInput);
    if (!r.ok) throw new Error(r.details.join());
    expect(r.input.launchArgs).toEqual(["--b", "--a"]);
    expect(r.compiled.args.slice(-2)).toEqual(["--b", "--a"]);
  });
});
