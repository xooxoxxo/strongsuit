/**
 * `suit new`, `show`, `status`, `list` and `import` on the core (plan
 * Task 15), through `runCli`. `~/.claude` is always a synthetic home.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { libraryDir, lockFilePath, suitsDir } from "../../src/core/home.js";
import { within } from "../../src/commands/core/import.js";
import { recordSession } from "../../src/core/launch/sessions.js";
import { readLockV2, recordLocalOrigin, type SuitLock } from "../../src/core/lock.js";
import { loadSuitDoc } from "../../src/core/suits.js";
import {
  FIXTURE_SERVER_MJS,
  outsideDir,
  reviewedLocal,
  runCli,
  syntheticClaudeHome,
  useTempHome,
  withFakeClaudeOnPath,
  writeLibraryFile,
  writeSuit,
} from "../core/helpers.js";

useTempHome();

function entry(name: string): SuitLock | undefined {
  const read = readLockV2();
  return read.state === "ok" ? read.lock.suits[name] : undefined;
}

const SESSION_ENV = "STRONGSUIT_SESSION_ID";
const hadSession = Object.hasOwn(process.env, SESSION_ENV);
const prevSession = process.env[SESSION_ENV];
afterEach(() => {
  if (hadSession) process.env[SESSION_ENV] = prevSession;
  else delete process.env[SESSION_ENV];
});

describe("suit new", () => {
  it("copies a skill found only in ~/.claude/skills and records a local origin", async () => {
    syntheticClaudeHome({ ".claude/skills/alpha/SKILL.md": "alpha body", ".claude/skills/alpha/ref/x.md": "x" });
    const r = await runCli(["new", "coding", "--skills", "alpha"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("copied skill 'alpha' from ~/.claude/skills into the library");
    expect(fs.readFileSync(path.join(libraryDir(), "skills", "alpha", "SKILL.md"), "utf8")).toBe("alpha body");
    expect(fs.readFileSync(path.join(libraryDir(), "skills", "alpha", "ref", "x.md"), "utf8")).toBe("x");
    expect(fs.lstatSync(path.join(libraryDir(), "skills", "alpha")).isSymbolicLink()).toBe(false);
    const doc = loadSuitDoc("coding");
    expect(doc.version).toBe(2);
    expect(doc.manifest.skills).toEqual(["alpha"]);
    expect(entry("coding")).toMatchObject({ revision: 0, origin: { kind: "local", createdBy: "suit new" } });
  });

  it("uses a skill already in the library without copying", async () => {
    syntheticClaudeHome({ ".claude/skills/alpha/SKILL.md": "from claude home" });
    writeLibraryFile("skills", "alpha", { "SKILL.md": "library copy" });
    const r = await runCli(["new", "coding", "--skills", "alpha"]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("copied");
    expect(fs.readFileSync(path.join(libraryDir(), "skills", "alpha", "SKILL.md"), "utf8")).toBe("library copy");
  });

  it("a skill in neither place exits 1, names it and writes nothing", async () => {
    syntheticClaudeHome({ ".claude/skills/alpha/SKILL.md": "a" });
    const r = await runCli(["new", "coding", "--skills", "alpha,nosuch"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("nosuch");
    expect(fs.existsSync(path.join(suitsDir(), "coding"))).toBe(false);
    expect(fs.existsSync(path.join(libraryDir(), "skills", "alpha"))).toBe(false);
    expect(entry("coding")).toBeUndefined();
  });

  it("an existing suit exits 1 and names its file", async () => {
    syntheticClaudeHome({});
    const file = writeSuit("coding", "version: 2\nname: coding\n");
    const r = await runCli(["new", "coding"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`suit 'coding' exists; edit ${file}`);
    expect(fs.readFileSync(file, "utf8")).toBe("version: 2\nname: coding\n");
  });
});

describe("suit new refusals", () => {
  it("a lock entry with no suit file names the lock and the key", async () => {
    syntheticClaudeHome({});
    recordLocalOrigin("coding", "suit new");
    const r = await runCli(["new", "coding"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(lockFilePath());
    expect(r.stderr).toContain("(suits.coding)");
    expect(r.stderr).toContain("remove that entry or pick another name");
    expect(fs.existsSync(path.join(suitsDir(), "coding"))).toBe(false);
  });

  it("a suit dir without suit.yaml says so instead of naming a missing file", async () => {
    syntheticClaudeHome({});
    fs.mkdirSync(path.join(suitsDir(), "coding"), { recursive: true });
    const r = await runCli(["new", "coding"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("exists without a suit.yaml");
    expect(r.stderr).not.toContain("edit");
  });
});

describe("suit import", () => {
  it("copies a linked source from its target, never as a link", async () => {
    const dir = outsideDir();
    const real = path.join(dir, "real");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "SKILL.md"), "s");
    fs.symlinkSync(path.join(real, "SKILL.md"), path.join(real, "LINKED.md"));
    fs.symlinkSync(real, path.join(dir, "link"));
    const r = await runCli(["import", path.join(dir, "link")]);
    expect(r.code).toBe(0);
    const dest = path.join(libraryDir(), "skills", "link");
    expect(fs.lstatSync(dest).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(dest, "LINKED.md")).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(dest, "LINKED.md"), "utf8")).toBe("s");
  });

  it.skipIf(process.platform === "win32")(
    "imports a read-only (0555) skill folder with a read-only subdir, then reviews and runs it",
    async () => {
      syntheticClaudeHome({});
      const dir = outsideDir();
      const prevCwd = process.cwd();
      process.chdir(dir);
      onTestFinished(() => process.chdir(prevCwd));
      const { logFile } = withFakeClaudeOnPath();
      const src = path.join(dir, "ro-skill");
      fs.mkdirSync(path.join(src, "ref"), { recursive: true });
      fs.writeFileSync(path.join(src, "SKILL.md"), "read-only skill");
      fs.writeFileSync(path.join(src, "ref", "x.md"), "x");
      for (const f of ["SKILL.md", "ref/x.md"]) fs.chmodSync(path.join(src, f), 0o444);
      fs.chmodSync(path.join(src, "ref"), 0o555);
      fs.chmodSync(src, 0o555);

      const r = await runCli(["import", src]);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      const dest = path.join(libraryDir(), "skills", "ro-skill");
      expect(fs.statSync(dest).mode & 0o777).toBe(0o555);
      expect(fs.statSync(path.join(dest, "ref")).mode & 0o777).toBe(0o555);
      expect(fs.readFileSync(path.join(dest, "ref", "x.md"), "utf8")).toBe("x");
      expect(fs.readdirSync(path.dirname(dest)).filter((n) => n.startsWith("."))).toEqual([]);

      writeSuit("ro", "version: 2\nname: ro\nskills: [ro-skill]\n");
      const review = await runCli(["review", "ro", "--yes"]);
      expect(review.stderr).toBe("");
      expect(review.code).toBe(0);
      const run = await runCli(["run", "ro", "--no-input"]);
      expect(run.code).toBe(0);
      const [call] = fs
        .readFileSync(logFile, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l));
      const pluginDir = call.argv[call.argv.indexOf("--plugin-dir") + 1];
      expect(fs.readFileSync(path.join(pluginDir, "skills", "ro-skill", "ref", "x.md"), "utf8")).toBe("x");
    },
    60_000,
  );

  it("copies a directory into library/<kind>/<name>, never moving it", async () => {
    const src = path.join(outsideDir(), "my-skill");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "SKILL.md"), "s");
    const r = await runCli(["import", src, "--as", "renamed"]);
    expect(r.code).toBe(0);
    expect(fs.readFileSync(path.join(libraryDir(), "skills", "renamed", "SKILL.md"), "utf8")).toBe("s");
    expect(fs.existsSync(path.join(src, "SKILL.md"))).toBe(true);
  });

  /** A skill folder in a fresh outside dir; returns [outside dir, skill dir]. */
  function skillSource(): [string, string] {
    const dir = outsideDir();
    const src = path.join(dir, "src");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "SKILL.md"), "s");
    return [dir, src];
  }
  const libraryHas = (): string[] => {
    try {
      return fs.readdirSync(path.join(libraryDir(), "skills"));
    } catch {
      return [];
    }
  };

  it("the inside-the-source check (R44) follows the platform's path rules", () => {
    const w = path.win32;
    expect(within("C:\\src\\skill", "C:\\src\\skill", w)).toBe(true);
    expect(within("C:\\src\\skill", "c:\\SRC\\Skill\\nested\\ssh", w)).toBe(true);
    expect(within("C:\\src\\skill", "C:\\src\\skill\\..hidden", w)).toBe(true);
    expect(within("C:\\src\\skill", "C:\\src\\skill-other", w)).toBe(false);
    expect(within("C:\\src\\skill", "C:\\src", w)).toBe(false);
    expect(within("C:\\src\\skill", "D:\\src\\skill\\x", w)).toBe(false);
    const p = path.posix;
    expect(within("/src/skill", "/src/skill/a", p)).toBe(true);
    expect(within("/src/skill", "/SRC/skill/a", p)).toBe(false);
    expect(within("/src/skill", "/src/skill-other", p)).toBe(false);
    expect(within("/src/skill", "/src", p)).toBe(false);
  });

  it("refuses a link to an ancestor of the source and writes nothing (R44)", async () => {
    const [, src] = skillSource();
    fs.symlinkSync("..", path.join(src, "up"));
    const r = await runCli(["import", src]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("link 'up' points outside the source");
    expect(libraryHas()).toEqual([]);
  });

  it("refuses a link to a private folder outside the source (R44)", async () => {
    const [, src] = skillSource();
    const secret = outsideDir();
    fs.writeFileSync(path.join(secret, "id_ed25519"), "private");
    fs.mkdirSync(path.join(src, "nested"));
    fs.symlinkSync(secret, path.join(src, "nested", "ssh"));
    const r = await runCli(["import", src]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`link '${path.join("nested", "ssh")}' points outside the source`);
    expect(libraryHas()).toEqual([]);
  });

  it("refuses a directory reached twice inside the source (fan-out)", async () => {
    const [, src] = skillSource();
    fs.mkdirSync(path.join(src, "d"));
    fs.writeFileSync(path.join(src, "d", "f"), "f");
    fs.symlinkSync("d", path.join(src, "e1"));
    fs.symlinkSync("d", path.join(src, "e2"));
    const r = await runCli(["import", src]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("'e1' reaches a directory already copied");
    expect(libraryHas()).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a failed copy with a read-only folder exits 1 and leaves no temp copy",
    async () => {
      const [, src] = skillSource();
      fs.mkdirSync(path.join(src, "a-ro"));
      fs.writeFileSync(path.join(src, "a-ro", "f"), "f");
      fs.chmodSync(path.join(src, "a-ro"), 0o500);
      fs.mkdirSync(path.join(src, "b"));
      fs.writeFileSync(path.join(src, "b", "unreadable"), "x");
      fs.chmodSync(path.join(src, "b", "unreadable"), 0o000);
      onTestFinished(() => {
        fs.chmodSync(path.join(src, "a-ro"), 0o700);
        fs.chmodSync(path.join(src, "b", "unreadable"), 0o600);
      });
      const r = await runCli(["import", src]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("can't import");
      expect(libraryHas()).toEqual([]);
    },
  );

  it("copies a .md file for kinds other than skills; an existing name exits 1", async () => {
    const src = path.join(outsideDir(), "deploy.md");
    fs.writeFileSync(src, "cmd");
    expect((await runCli(["import", src, "--kind", "commands"])).code).toBe(0);
    expect(fs.readFileSync(path.join(libraryDir(), "commands", "deploy.md"), "utf8")).toBe("cmd");
    const again = await runCli(["import", src, "--kind", "commands"]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("commands/deploy");
  });

  it("refuses a file as a skill and an unknown kind", async () => {
    const src = path.join(outsideDir(), "x.md");
    fs.writeFileSync(src, "x");
    expect((await runCli(["import", src])).code).toBe(1);
    expect((await runCli(["import", src, "--kind", "plugins"])).code).toBe(2);
  });
});

describe("suit show", () => {
  it("--json parses and has reviewState", async () => {
    syntheticClaudeHome({ ".claude/skills/alpha/SKILL.md": "a" });
    expect((await runCli(["new", "coding", "--skills", "alpha"])).code).toBe(0);
    const r = await runCli(["show", "coding", "--json"]);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.reviewState).toMatchObject({ state: "unreviewed", label: "needs review" });
    expect(doc.components.skills).toEqual(["alpha"]);
    expect(doc.origin).toBe("local");
  });

  it("prints components, the review state, pins and inactive owners", async () => {
    await reviewedLocal("s", "skills: [a]\n", { a: "x" });
    let r = await runCli(["show", "s"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("review: reviewed");
    expect(r.stdout).toContain("skills: a");
    expect(r.stdout).toMatch(/skills:a\s+[0-9a-f]{12}\s+local-origin/);

    writeLibraryFile("skills", "a", { "SKILL.md": "changed" });
    r = await runCli(["show", "s", "--json"]);
    expect(JSON.parse(r.stdout).reviewState).toMatchObject({ state: "drifted", label: "changed: skills:a" });
  });

  it("lists an owner left out at review with its reason", async () => {
    const mcp = `mcp:\n  one: {command: '${FIXTURE_SERVER_MJS}', args: [one]}\n`;
    await reviewedLocal("s", mcp, {}, { confirmBatch: async () => false });
    const r = await runCli(["show", "s"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/left out:\n {2}mcp:one: \S/);
    expect(JSON.parse((await runCli(["show", "s", "--json"])).stdout).inactive).toEqual([expect.objectContaining({ key: "mcp:one" })]);
  });

  it("an unknown suit exits 2", async () => {
    const r = await runCli(["show", "nosuch"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("no suit 'nosuch'");
  });
});

describe("suit status", () => {
  it("--json lists a recorded session for the cwd", async () => {
    recordSession({ id: "sess-1", suit: "coding", harness: "claude", cwd: process.cwd(), launchedAt: "2026-12-01T10:00:00.000Z", artifactKey: "k" });
    recordSession({ id: "elsewhere", suit: "coding", harness: "claude", cwd: outsideDir(), launchedAt: "2026-12-01T11:00:00.000Z", artifactKey: "k" });
    process.env[SESSION_ENV] = "sess-1";
    const r = await runCli(["status", "--json"]);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.sessions.map((s: { id: string }) => s.id)).toEqual(["sess-1"]);
    expect(doc.sessions[0]).toMatchObject({ suit: "coding", harness: "claude", launchedAt: "2026-12-01T10:00:00.000Z" });
    expect(doc.current).toMatchObject({ id: "sess-1", suit: "coding" });
  });

  it("lists up to 5, latest first, and marks the current shell's session", async () => {
    for (let i = 1; i <= 7; i++) {
      recordSession({ id: `s${i}`, suit: "coding", harness: "claude", cwd: process.cwd(), launchedAt: `2026-12-0${i}T10:00:00.000Z`, artifactKey: "k" });
    }
    process.env[SESSION_ENV] = "s6";
    const r = await runCli(["status"]);
    expect(r.code).toBe(0);
    const lines = r.stdout.trim().split("\n").filter((l) => /\bs\d\b/.test(l));
    expect(lines.map((l) => /\b(s\d)\b/.exec(l)![1])).toEqual(["s6", "s7", "s6", "s5", "s4", "s3"]);
    expect(r.stdout).toMatch(/\* s6/);
  });

  it("--short points at legacy-status and exits 2", async () => {
    const r = await runCli(["status", "--short"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--short moved: suit legacy-status --short");
  });

  it("a STRONGSUIT_SESSION_ID with no record says so", async () => {
    process.env[SESSION_ENV] = "gone";
    const r = await runCli(["status"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("this shell: session gone (no record)");
    expect(JSON.parse((await runCli(["status", "--json"])).stdout).current).toBeNull();
  });

  it("with no sessions says so and exits 0", async () => {
    delete process.env[SESSION_ENV];
    const r = await runCli(["status", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ current: null, sessions: [] });
  });
});

describe("suit list", () => {
  it("on an empty home prints the getting-started line and exits 0", async () => {
    const r = await runCli(["list"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("no suits yet: suit new <name>");
    const json = await runCli(["list", "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ suits: [] });
  });

  it("names each suit with its origin and review state", async () => {
    await reviewedLocal("a", "skills: [x]\n", { x: "x" });
    writeSuit("b", "version: 2\nname: b\n");
    const r = await runCli(["list"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/a\s+local\s+reviewed/);
    expect(r.stdout).toMatch(/b\s+unknown\s+needs review/);
    const json = JSON.parse((await runCli(["list", "--json"])).stdout);
    expect(json.suits).toEqual([
      expect.objectContaining({ name: "a", origin: "local", review: "reviewed" }),
      expect.objectContaining({ name: "b", origin: "unknown", review: "needs review" }),
    ]);
  });

  it("list --json includes extends and readOnly", async () => {
    writeSuit("base", "version: 2\nname: base\n");
    writeSuit("child", "version: 2\nname: child\nextends: [base]\n");
    const target = outsideDir();
    fs.writeFileSync(path.join(target, "suit.yaml"), "version: 2\nname: ext\n");
    fs.symlinkSync(target, path.join(suitsDir(), "ext"));
    const json = JSON.parse((await runCli(["list", "--json"])).stdout);
    expect(json.suits).toEqual([
      expect.objectContaining({ name: "base", extends: [], readOnly: false }),
      expect.objectContaining({ name: "child", extends: ["base"], readOnly: false }),
      expect.objectContaining({ name: "ext", extends: [], readOnly: true }),
    ]);
  });

  it("list --json gives an unloadable suit extends [] and readOnly true", async () => {
    writeSuit("bad", "version: 2\nname: bad\nextends: [[\n");
    const r = await runCli(["list", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).suits).toEqual([
      expect.objectContaining({ name: "bad", extends: [], readOnly: true }),
    ]);
  });
});

describe("legacy commands", () => {
  it("a legacy command's error escapes control characters (m3)", async () => {
    // Without a terminal, tailor throws naming the set: the error reaches the CLI's catch.
    const r = await runCli(["tailor", "x\x1by"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("suit new x\\x1by --skills");
    expect(r.stderr).not.toContain("x\x1by");
  });

  it("the help lists them under a Legacy heading", async () => {
    const r = await runCli(["--help"]);
    const legacy = r.stdout.slice(r.stdout.indexOf("Legacy"));
    expect(r.stdout).toContain("Legacy");
    for (const c of ["tailor", "legacy-show", "legacy-status", "legacy-list", "legacy-import"]) expect(legacy).toContain(c);
  });
});
