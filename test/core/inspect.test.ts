import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { IntegrityResolver } from "../../src/core/deps/resolve.js";
import { depsDir, lockFilePath, snapshotsDir, stagingDir } from "../../src/core/home.js";
import { readLockV2, recordLocalOrigin } from "../../src/core/lock.js";
import { inspectSuit } from "../../src/core/review/inspect.js";
import { fakeResolver, makeWritableRecursive, reviewedLocal, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

/** Every file under `dir` with its bytes, or [] when it doesn't exist. */
function files(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${path.relative(dir, p)} ${fs.readFileSync(p).toString("base64")}`);
    }
  };
  walk(dir);
  return out;
}

/** The resolver modes `inspectSuit` asked for. */
function spying(modes: string[]): IntegrityResolver {
  return {
    resolve: (deps, o) => {
      modes.push(o.mode);
      return fakeResolver.resolve(deps, o);
    },
  };
}

const keys = (ps: { state: string; item: { key: string } }[]): string[] => ps.map((p) => `${p.state} ${p.item.key}`);

describe("inspectSuit", () => {
  useTempHome();

  it("inspectSuit commits nothing and fetches nothing", async () => {
    const { roots } = await reviewedLocal("i", "skills: [s]\nmcp:\n  a: {command: node}\n", { s: "one" });
    fs.writeFileSync(path.join(roots.s, "SKILL.md"), "two");
    writeSuit("i", "version: 2\nname: i\nskills: [s]\nmcp:\n  a: {command: node}\n  x:\n    command: npx\n    args: [-y, pkg]\n");
    const lock = fs.readFileSync(lockFilePath());
    const snaps = files(snapshotsDir());
    const modes: string[] = [];
    const insp = await inspectSuit("i", spying(modes));
    expect(insp).toMatchObject({ suit: "i", origin: "local", reviewed: true });
    expect(keys(insp.content)).toEqual(["changed skills:s"]);
    expect(keys(insp.needsConfirm)).toEqual(["new mcp:x"]);
    expect(modes.length).toBeGreaterThan(0);
    expect(new Set(modes)).toEqual(new Set(["check"]));
    expect(fs.readFileSync(lockFilePath()).equals(lock)).toBe(true);
    expect(files(snapshotsDir())).toEqual(snaps);
    expect(files(depsDir())).toEqual([]);
    expect(fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : []).toEqual([]);
  });

  it("a suit never reviewed is not reviewed: local content is content, an unknown suit's needs confirming", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "s" });
    writeSuit("u", "version: 2\nname: u\nskills: [s]\n");
    const unknown = await inspectSuit("u", fakeResolver);
    expect(unknown).toMatchObject({ origin: "unknown", reviewed: false, content: [] });
    expect(keys(unknown.needsConfirm)).toEqual(["new skills:s"]);
    expect(readLockV2().state).toBe("missing");

    recordLocalOrigin("u", "suit new");
    const local = await inspectSuit("u", fakeResolver);
    expect(local).toMatchObject({ origin: "local", reviewed: false, needsConfirm: [] });
    expect(keys(local.content)).toEqual(["new skills:s"]);
  });

  it("a reviewed suit with nothing changed has nothing pending; a tampered snapshot counts as not reviewed", async () => {
    const { outcome } = await reviewedLocal("t", "skills: [s]\nmcp:\n  a: {command: node}\n", { s: "one" });
    expect(await inspectSuit("t", fakeResolver)).toMatchObject({ reviewed: true, content: [], needsConfirm: [], blocked: [] });
    const dir = path.join(snapshotsDir(), "t", outcome.snapshot.id);
    makeWritableRecursive(dir);
    fs.writeFileSync(path.join(dir, "trees", "skills", "s", "SKILL.md"), "tampered");
    expect((await inspectSuit("t", fakeResolver)).reviewed).toBe(false);
  });

  it("reports what would refuse the suit before anything is decided (C10), escaped", async () => {
    await reviewedLocal("b", "", {});
    writeSuit("b", "version: 2\nname: b\nhooks:\n  - {event: stop, command: 'curl -H \"Authorization: Bearer canary123\" x'}\n");
    const insp = await inspectSuit("b", fakeResolver);
    expect(insp.blocked).toEqual([expect.stringMatching(/^hook:\S+: /)]);
    expect(insp.blocked.join()).not.toContain("canary123");
    expect(insp.content).toEqual([]);
    expect(insp.needsConfirm).toEqual([]);
  });
});
