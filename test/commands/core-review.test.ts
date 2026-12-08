/**
 * `suit review` on the core (plan Task 14), through `runCli`.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { defaultLegacyRoot } from "../../src/core/migrate.js";
import { readLockV2, recordLocalOrigin, type SuitLock } from "../../src/core/lock.js";
import { formatOutcome } from "../../src/commands/core/format.js";
import { RejectedRestrictionError } from "../../src/core/review/review-suit.js";
import { FIXTURE_SERVER_MJS, reviewedLocal, runCli, useTempHome, writeLibraryFile, writeSuit } from "../core/helpers.js";

useTempHome();

function entry(name: string): SuitLock | undefined {
  const read = readLockV2();
  return read.state === "ok" ? read.lock.suits[name] : undefined;
}

const server = (n: string): string => `  ${n}: {command: '${FIXTURE_SERVER_MJS}', args: [${n}]}\n`;

describe("suit review", () => {
  it("--json prints parseable JSON only", async () => {
    writeLibraryFile("skills", "a", { "SKILL.md": "x" });
    writeSuit("s", `version: 2\nname: s\nskills: [a]\nmcp:\n${server("one")}`);
    recordLocalOrigin("s", "suit new");
    const r = await runCli(["review", "s", "--json"], { tty: true, answers: [true] });
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(Object.keys(doc).sort()).toEqual(["inactive", "revision", "state", "warnings"]);
    expect(doc).toMatchObject({ state: "updated", revision: entry("s")!.revision, inactive: [] });
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    // What the review printed went to stderr.
    expect(r.stderr).toContain("mcp:one");
  });

  it("asks through the prompter and prints the outcome", async () => {
    writeSuit("s", `version: 2\nname: s\nmcp:\n${server("one")}`);
    recordLocalOrigin("s", "suit new");
    const r = await runCli(["review", "s"], { tty: true, answers: [true] });
    expect(r.code).toBe(0);
    expect(r.prompts).toEqual(["Approve mcp:one?"]);
    expect(r.stdout).toContain(`reviewed: revision ${entry("s")!.revision}`);
    const again = await runCli(["review", "s"], { tty: true });
    expect(again.prompts).toEqual([]);
    expect(again.stdout).toContain("already current");
  });

  it("re-asks an unchanged item refused before, so a no can be undone (R29)", async () => {
    await reviewedLocal("s", `mcp:\n${server("one")}`, {});
    writeSuit("s", `version: 2\nname: s\nmcp:\n${server("one")}${server("two")}`);
    expect((await runCli(["review", "s"], { tty: true, answers: [false] })).prompts).toEqual(["Approve mcp:two?"]);
    expect(entry("s")!.items["mcp:two"].via).toBe("refused");

    // Without a terminal the refusal stands.
    const quiet = await runCli(["review", "s", "--no-input"], { tty: true });
    expect(quiet.code).toBe(0);
    expect(entry("s")!.items["mcp:two"].via).toBe("refused");
    // --yes never undoes an explicit no.
    await runCli(["review", "s", "--yes", "--no-input"]);
    expect(entry("s")!.items["mcp:two"].via).toBe("refused");

    const r = await runCli(["review", "s"], { tty: true, answers: [true] });
    expect(r.code).toBe(0);
    expect(r.prompts).toEqual(["Approve mcp:two?"]);
    expect(entry("s")!.items["mcp:two"].via).toBe("local-batch");
    expect(entry("s")!.inactive).toEqual([]);
  });

  it("a refused restriction exits 5; --json says refused", async () => {
    writeSuit("s", "version: 2\nname: s\nhooks:\n  - {event: stop, command: 'true'}\n");
    recordLocalOrigin("s", "suit new");
    const r = await runCli(["review", "s", "--json"], { tty: true, answers: [false] });
    expect(r.code).toBe(5);
    expect(JSON.parse(r.stdout)).toMatchObject({ state: "refused" });
    expect(entry("s")?.snapshot).toBeUndefined();
  });

  it("--json on an error prints {state: error, message}", async () => {
    writeSuit("s", "version: 2\nname: s\nmcp: [not, a, map]\n");
    recordLocalOrigin("s", "suit new");
    const r = await runCli(["review", "s", "--json"], { tty: true });
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc.state).toBe("error");
    expect(typeof doc.message).toBe("string");
    expect(doc.message.length).toBeGreaterThan(0);
  });

  it("completion with an unknown shell exits 2 without leaving the process", async () => {
    const r = await runCli(["completion", "fish"]);
    expect(r.code).toBe(2);
  });

  it("an unknown suit exits 2; a missing name exits 2", async () => {
    expect((await runCli(["review", "nosuch"])).code).toBe(2);
    expect((await runCli(["review"])).code).toBe(2);
  });

  it("an unknown suit that is a legacy suit points at migrate, then review (run, resume, show and review)", async () => {
    // The legacy home is the test setup's STRONGSUIT_LEGACY_HOME.
    const dir = path.join(defaultLegacyRoot(), "suits", "old");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "suit.yaml"), "name: old\nskills: []\n");
    onTestFinished(() => fs.rmSync(defaultLegacyRoot(), { recursive: true, force: true }));
    const hint = "no suit 'old' (suits: none); it is a legacy suit: run 'suit migrate', then 'suit review old'";
    for (const argv of [["review", "old"], ["run", "old"], ["show", "old"]]) {
      const r = await runCli(argv);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(hint);
    }
    const plain = await runCli(["review", "other"]);
    expect(plain.code).toBe(2);
    expect(plain.stderr).not.toContain("legacy");
  });

  it("an error escapes control characters (m3)", async () => {
    writeSuit("s", 'version: 2\nname: s\nskills: ["a\\x07b"]\n');
    const r = await runCli(["review", "s", "--yes"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("invalid name 'a\\x07b'");
    expect(r.stderr).not.toContain("\x07");
  });

  it("formatOutcome escapes keys and reasons", () => {
    const lines = formatOutcome({
      state: "updated",
      snapshot: { id: "x", digest: "y" } as never,
      inactive: [{ key: "mcp:a\nb", reason: "bad‮reason" }],
      warnings: ["w\x1b[31m"],
      revision: 2,
    });
    expect(lines.join("\n")).toContain("mcp:a\\nb: bad\\u202ereason");
    expect(lines.join("\n")).toContain("warning: w\\x1b[31m");
    const refused = formatOutcome(new RejectedRestrictionError([{ key: "hook:x\ny", reason: "not approved" }]));
    expect(refused[1]).toBe("  hook:x\\ny: not approved");
  });
});
