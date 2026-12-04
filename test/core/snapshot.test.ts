import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { snapshotsDir, stagingDir } from "../../src/core/home.js";
import { PublishError } from "../../src/core/publish.js";
import { loadSnapshot, publishSnapshot, SnapshotTamperError, type SnapshotBody } from "../../src/core/snapshot.js";
import { stageSuit, type Stage } from "../../src/core/stage.js";
import { fakeResolver, makeWritableRecursive, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

describe("snapshots", () => {
  const home = useTempHome();

  async function staged(files: Record<string, string>, exec: string[] = []) {
    const root = writeLibraryFile("skills", "s", files);
    for (const f of exec) fs.chmodSync(path.join(root, f), 0o755);
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    return stageSuit("t", { kind: "library" }, "local", fakeResolver);
  }
  const body = (st: Stage): SnapshotBody => ({
    manifest: st.manifest,
    hookIds: st.hookIds,
    xHookIds: st.xHookIds,
    deps: st.deps,
    inactive: st.inactive,
    sourceManifestHash: st.sourceManifestHash,
  });
  const tmpDirs = (): string[] => fs.readdirSync(path.join(snapshotsDir(), "t")).filter((n) => n.startsWith(".tmp"));
  const stages = (): string[] => (fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : []);

  it("keeps executable helpers executable and loadable", async () => {
    const st = await staged({ "SKILL.md": "x", "run.sh": "echo" }, ["run.sh"]);
    const snap = loadSnapshot(publishSnapshot(st, body(st), ["skills:s"]));
    expect(home()).toBeTruthy();
    expect(fs.readFileSync(path.join(snap.trees["skills:s"].root, "run.sh"), "utf8")).toBe("echo");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(snap.trees["skills:s"].root, "run.sh")).mode & 0o777).toBe(0o555);
      expect(fs.statSync(path.join(snap.trees["skills:s"].root, "SKILL.md")).mode & 0o777).toBe(0o444);
      expect(fs.statSync(snap.trees["skills:s"].root).mode & 0o777).toBe(0o555);
    }
  });

  it("publishes the layout and the digest the brief names, and consumes the stage", async () => {
    const st = await staged({ "SKILL.md": "x" });
    const b = body(st);
    const ref = publishSnapshot(st, b, ["skills:s"]);
    expect(ref.suit).toBe("t");
    expect(ref.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(ref.id).toBe(ref.digest.slice(0, 16));
    const dir = path.join(snapshotsDir(), "t", ref.id);
    expect(fs.readdirSync(dir).sort()).toEqual(["snapshot.json", "trees"]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "snapshot.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(b)));
    const snap = loadSnapshot(ref);
    expect(snap.ref).toEqual(ref);
    expect(snap.body.hookIds).toEqual(st.hookIds);
    expect(snap.trees["skills:s"]).toMatchObject({ kind: "skills", name: "s", root: path.join(dir, "trees", "skills", "s"), hash: st.trees["skills:s"].hash });
    expect(fs.existsSync(st.dir)).toBe(false);
    expect(stages()).toEqual([]);
    expect(tmpDirs()).toEqual([]);
  });

  it("leaves trees that are not kept out of the snapshot", async () => {
    const st = await staged({ "SKILL.md": "x" });
    const snap = loadSnapshot(publishSnapshot(st, body(st), []));
    expect(Object.keys(snap.trees)).toEqual([]);
    expect(fs.existsSync(path.join(snapshotsDir(), "t", snap.ref.id, "trees", "skills"))).toBe(false);
  });

  it("keeps the single-file form of a component", async () => {
    const lib = path.join(home(), "library", "rules");
    fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(lib, "r.md"), "rule");
    writeSuit("t", "version: 2\nname: t\nrules: [r]\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    const snap = loadSnapshot(publishSnapshot(st, body(st), ["rules:r"]));
    expect(snap.trees["rules:r"].root).toBe(path.join(snapshotsDir(), "t", snap.ref.id, "trees", "rules", "r.md"));
    expect(fs.readFileSync(snap.trees["rules:r"].root, "utf8")).toBe("rule");
  });

  it("refuses a tree key the stage doesn't have, and a hookIds list that isn't parallel", async () => {
    const st = await staged({ "SKILL.md": "x" });
    expect(() => publishSnapshot(st, body(st), ["skills:nope"])).toThrow(/skills:nope/);
    const st2 = await staged({ "SKILL.md": "x" });
    expect(() => publishSnapshot(st2, { ...body(st2), hookIds: ["h1"] }, ["skills:s"])).toThrow(/hookIds/);
    expect(stages()).toEqual([]);
  });

  it.each(["edit", "add", "remove", "body"])("detects %s tampering (Review Focus 5)", async (kind) => {
    const st = await staged({ "SKILL.md": "x" });
    const ref = publishSnapshot(st, body(st), ["skills:s"]);
    const dir = path.join(snapshotsDir(), "t", ref.id);
    makeWritableRecursive(dir);
    ({
      edit: () => fs.writeFileSync(path.join(dir, "trees/skills/s/SKILL.md"), "y"),
      add: () => fs.writeFileSync(path.join(dir, "trees/skills/s/new"), ""),
      remove: () => fs.rmSync(path.join(dir, "trees/skills/s/SKILL.md")),
      body: () => fs.writeFileSync(path.join(dir, "snapshot.json"), "{}"),
    })[kind]!();
    expect(() => loadSnapshot(ref)).toThrow(SnapshotTamperError);
  });

  it("detects a lost exec bit through the tree digest", async () => {
    const st = await staged({ "SKILL.md": "x", "run.sh": "echo" }, ["run.sh"]);
    const ref = publishSnapshot(st, body(st), ["skills:s"]);
    const dir = path.join(snapshotsDir(), "t", ref.id);
    makeWritableRecursive(dir);
    fs.chmodSync(path.join(dir, "trees/skills/s/run.sh"), 0o644);
    if (process.platform !== "win32") expect(() => loadSnapshot(ref)).toThrow(SnapshotTamperError);
    else expect(loadSnapshot(ref).ref).toEqual(ref);
  });

  it("names the path, never the content, and carries the ref", async () => {
    const st = await staged({ "SKILL.md": "x" });
    const ref = publishSnapshot(st, body(st), ["skills:s"]);
    const dir = path.join(snapshotsDir(), "t", ref.id);
    makeWritableRecursive(dir);
    fs.writeFileSync(path.join(dir, "snapshot.json"), "not json SECRET-VALUE");
    let caught: unknown;
    try {
      loadSnapshot(ref);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SnapshotTamperError);
    expect((caught as SnapshotTamperError).ref).toEqual(ref);
    expect((caught as Error).message).toContain("snapshot.json");
    expect((caught as Error).message).not.toContain("SECRET-VALUE");
  });

  it.each([
    ["an extra top-level file", (dir: string) => fs.writeFileSync(path.join(dir, "extra"), "")],
    ["an extra tree", (dir: string) => fs.mkdirSync(path.join(dir, "trees/skills/other"))],
    ["a stray file in trees", (dir: string) => fs.writeFileSync(path.join(dir, "trees/skills/stray"), "")],
    ["a missing tree", (dir: string) => fs.rmSync(path.join(dir, "trees/skills/s"), { recursive: true })],
    ["a missing body", (dir: string) => fs.rmSync(path.join(dir, "snapshot.json"))],
  ])("detects %s", async (_label, tamper) => {
    const st = await staged({ "SKILL.md": "x" });
    const ref = publishSnapshot(st, body(st), ["skills:s"]);
    const dir = path.join(snapshotsDir(), "t", ref.id);
    makeWritableRecursive(dir);
    tamper(dir);
    expect(() => loadSnapshot(ref)).toThrow(SnapshotTamperError);
  });

  it("follows no link out of the snapshot", async () => {
    const st = await staged({ "SKILL.md": "x" });
    const ref = publishSnapshot(st, body(st), ["skills:s"]);
    const dir = path.join(snapshotsDir(), "t", ref.id);
    makeWritableRecursive(dir);
    // The same bytes, reached through links: still a tamper.
    const outside = path.join(home(), "outside");
    fs.mkdirSync(outside);
    fs.copyFileSync(path.join(dir, "snapshot.json"), path.join(outside, "snapshot.json"));
    fs.rmSync(path.join(dir, "snapshot.json"));
    fs.symlinkSync(path.join(outside, "snapshot.json"), path.join(dir, "snapshot.json"));
    expect(() => loadSnapshot(ref)).toThrow(SnapshotTamperError);

    const st2 = await staged({ "SKILL.md": "y" });
    const ref2 = publishSnapshot(st2, body(st2), ["skills:s"]);
    const dir2 = path.join(snapshotsDir(), "t", ref2.id);
    makeWritableRecursive(dir2);
    fs.renameSync(path.join(dir2, "trees/skills/s"), path.join(outside, "s"));
    fs.symlinkSync(path.join(outside, "s"), path.join(dir2, "trees/skills/s"));
    expect(() => loadSnapshot(ref2)).toThrow(SnapshotTamperError);
  });

  it("refuses a ref whose id doesn't match its digest, or that names no snapshot", async () => {
    const st = await staged({ "SKILL.md": "x" });
    const ref = publishSnapshot(st, body(st), ["skills:s"]);
    expect(() => loadSnapshot({ ...ref, id: "0000000000000000" })).toThrow(SnapshotTamperError);
    expect(() => loadSnapshot({ ...ref, id: "../../x" })).toThrow(SnapshotTamperError);
    expect(() => loadSnapshot({ ...ref, suit: "../t" })).toThrow(SnapshotTamperError);
  });

  it("a concurrent identical publish reuses the first and leaves no tmp", async () => {
    const [a, b] = [await staged({ "SKILL.md": "x" }), await staged({ "SKILL.md": "x" })];
    const ra = publishSnapshot(a, body(a), ["skills:s"]),
      rb = publishSnapshot(b, body(b), ["skills:s"]);
    expect(rb).toEqual(ra);
    expect(tmpDirs()).toEqual([]);
    expect(stages()).toEqual([]);
    expect(loadSnapshot(rb).ref).toEqual(ra);
  });

  it("refuses, and never replaces, a corrupt snapshot already at the target id (principle 5)", async () => {
    const a = await staged({ "SKILL.md": "x" });
    const ra = publishSnapshot(a, body(a), ["skills:s"]);
    const dir = path.join(snapshotsDir(), "t", ra.id);
    makeWritableRecursive(dir);
    fs.writeFileSync(path.join(dir, "trees/skills/s/SKILL.md"), "tampered");
    const b = await staged({ "SKILL.md": "x" });
    expect(() => publishSnapshot(b, body(b), ["skills:s"])).toThrow(PublishError);
    expect(fs.readFileSync(path.join(dir, "trees/skills/s/SKILL.md"), "utf8")).toBe("tampered");
    expect(tmpDirs()).toEqual([]);
    expect(stages()).toEqual([]);
  });
});
