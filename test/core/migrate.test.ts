/**
 * Copy-only `suit migrate` (plan Task 16): a legacy `~/.claude/strongsuit`
 * root (here a synthetic one under `STRONGSUIT_LEGACY_HOME`) is copied into
 * the core home and left byte-identical.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { claudeAdapter } from "../../src/core/adapters/claude/index.js";
import { libraryDir, lockFilePath, suitsDir } from "../../src/core/home.js";
import { readLockV2, recordLocalOrigin, type SuitLock } from "../../src/core/lock.js";
import { shownPath } from "../../src/commands/core/migrate.js";
import { applyMigration, planMigration } from "../../src/core/migrate.js";
import { prepare } from "../../src/core/prepare.js";
import { loadSuitDoc } from "../../src/core/suits.js";
import { fakeClaude, fakeResolver, outsideDir, runCli, syntheticClaudeHome, useTempHome, withFakeClaudeOnPath, writeLibraryFile } from "./helpers.js";

useTempHome();

const T = 60_000;

/** A fresh `STRONGSUIT_LEGACY_HOME` (the legacy `~/.claude`) for this test; returns its real path. */
function legacyHome(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-legacy-mig-")));
  const had = Object.hasOwn(process.env, "STRONGSUIT_LEGACY_HOME");
  const prev = process.env.STRONGSUIT_LEGACY_HOME;
  process.env.STRONGSUIT_LEGACY_HOME = dir;
  onTestFinished(() => {
    if (had) process.env.STRONGSUIT_LEGACY_HOME = prev;
    else delete process.env.STRONGSUIT_LEGACY_HOME;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function write(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
}

/** sha256 over every entry under `dir`: its path, type, mode, bytes or link target. */
function treeHash(dir: string): string {
  const h = createHash("sha256");
  const visit = (abs: string, rel: string): void => {
    for (const name of fs.readdirSync(abs).sort()) {
      const p = path.join(abs, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = fs.lstatSync(p);
      h.update(`${r}\0${st.mode}\0`);
      if (st.isSymbolicLink()) h.update(`link:${fs.readlinkSync(p)}\0`);
      else if (st.isDirectory()) visit(p, r);
      else h.update(fs.readFileSync(p));
      h.update("\0");
    }
  };
  visit(dir, "");
  return h.digest("hex");
}

function entry(name: string): SuitLock | undefined {
  const read = readLockV2();
  return read.state === "ok" ? read.lock.suits[name] : undefined;
}

const FRAGMENT = "Always answer in haiku.\n";
const POSIX = process.platform !== "win32";

/**
 * The legacy `~/.claude`: suits `local` (a flat SessionStart hook and a
 * claudemd reference to `notes/style.md`), `inst` (installed: the legacy lock
 * has its source) and `lost` (claudemd `gone.md`, which doesn't exist); skill
 * `alpha` and skill `beta`, a link to a folder outside the root (a plain
 * folder on Windows, where links need privileges); a command.
 * Returns the legacy root and the hook's marker file.
 */
function legacyFixture(): { claude: string; root: string; marker: string } {
  const claude = legacyHome();
  const root = path.join(claude, "strongsuit");
  const outside = outsideDir();
  const marker = path.join(outsideDir(), "session-start");
  write(outside, { "beta/SKILL.md": "beta body\n", "beta/ref/x.md": "x\n" });
  write(claude, {
    "notes/style.md": FRAGMENT,
    "strongsuit/library/alpha/SKILL.md": "alpha body\n",
    "strongsuit/library/commands/deploy.md": "deploy it\n",
    "strongsuit/suits/local/suit.yaml":
      "name: local\ncomponents:\n  skills: [alpha]\n  claudemd: [notes/style.md]\n" +
      `  hooks:\n    - {event: SessionStart, command: 'touch ${marker}'}\n`,
    "strongsuit/suits/inst/suit.yaml": "name: inst\ncomponents:\n  skills: [alpha, beta]\n  commands: [deploy]\n",
    "strongsuit/suits/lost/suit.yaml": "name: lost\ncomponents:\n  claudemd: [gone.md]\n",
    "strongsuit/suit.lock": JSON.stringify({ version: 1, suits: { inst: { source: "github:x/y", components: [] } } }),
  });
  if (POSIX) fs.symlinkSync(path.join(outside, "beta"), path.join(root, "library", "beta"));
  else write(root, { "library/beta/SKILL.md": "beta body\n", "library/beta/ref/x.md": "x\n" });
  return { claude, root, marker };
}

describe("suit migrate", () => {
  it("copies suits, library and fragments and leaves the legacy tree byte-identical", async () => {
    const { claude, root } = legacyFixture();
    const before = treeHash(claude);
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`copied 7, skipped 0, unreadable 0, unresolved 1; your old suits in ${shownPath(root)} are untouched`);
    expect(treeHash(claude)).toBe(before);

    expect(fs.readFileSync(path.join(libraryDir(), "skills", "alpha", "SKILL.md"), "utf8")).toBe("alpha body\n");
    expect(fs.readFileSync(path.join(libraryDir(), "skills", "beta", "ref", "x.md"), "utf8")).toBe("x\n");
    expect(fs.lstatSync(path.join(libraryDir(), "skills", "beta")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(libraryDir(), "commands", "deploy.md"), "utf8")).toBe("deploy it\n");
    if (POSIX) expect(r.stdout).toMatch(/skills\/beta: copy .*link/);

    const local = loadSuitDoc("local");
    expect(local.version).toBe(2);
    expect(local.manifest.rules).toEqual(["local-style"]);
    expect(local.manifest.x.claude).toEqual({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: expect.stringContaining("touch ") }] }] } });
    expect(fs.readFileSync(path.join(libraryDir(), "rules", "local-style.md"), "utf8")).toBe(FRAGMENT);
    expect(entry("local")).toMatchObject({ revision: 0, origin: { kind: "local", createdBy: "migrate" } });

    expect(loadSuitDoc("lost").manifest.x.claude).toBeUndefined();
    expect(loadSuitDoc("lost").manifest.rules).toEqual([]);
  });

  it("an installed suit keeps its remote origin, and its review asks per item", async () => {
    legacyFixture();
    expect((await runCli(["migrate"])).code).toBe(0);
    expect(entry("inst")).toMatchObject({ revision: 0, origin: { kind: "remote", source: "github:x/y" } });
    expect(entry("inst")!.origin).not.toHaveProperty("ref");
    const r = await runCli(["review", "inst"], { tty: true, answers: [true, true, true] });
    expect(r.code).toBe(0);
    expect(r.prompts).toEqual(["Approve skills:alpha?", "Approve skills:beta?", "Approve commands:deploy?"]);
    expect(Object.values(entry("inst")!.items).map((p) => p.via)).toEqual(["prompt", "prompt", "prompt"]);
  });

  it.skipIf(!POSIX)(
    "the local suit's fragment reaches rules.md and its v1 hook runs at SessionStart",
    async () => {
      const { marker } = legacyFixture();
      syntheticClaudeHome({});
      expect((await runCli(["migrate"])).code).toBe(0);
      const prev = process.cwd();
      process.chdir(outsideDir());
      onTestFinished(() => process.chdir(prev));
      const { logFile } = withFakeClaudeOnPath();
      // Migrated, not yet reviewed: a run without input waits for the review and launches nothing.
      const early = await runCli(["run", "local", "--no-input"]);
      expect(early.code).toBe(3);
      expect(early.stderr).toContain("suit 'local' needs review: run 'suit review local'");
      expect(fs.readFileSync(logFile, "utf8")).toBe("");
      expect(fs.existsSync(marker)).toBe(false);

      const reviewed = await runCli(["review", "local"], { tty: true, answers: [true] });
      expect(reviewed.stderr).toBe("");
      expect(reviewed.code).toBe(0);
      expect(reviewed.prompts).toEqual(["Approve xhook:claude:local.0?"]);

      const restore = fakeClaude();
      try {
        const p = await prepare({ spec: "local", adapter: claudeAdapter(), cwd: outsideDir(), args: [], resume: false, flags: {}, resolver: fakeResolver });
        if (!p.ok) throw new Error(p.details.join("\n"));
        expect(fs.readFileSync(path.join(p.compiled.artifactDir, "rules.md"), "utf8")).toContain(FRAGMENT);
      } finally {
        restore();
      }

      const run = await runCli(["run", "local", "--no-input"]);
      expect(run.code).toBe(0);
      expect(fs.existsSync(marker)).toBe(true);
    },
    T,
  );

  it("reports an unresolved fragment and leaves it out", async () => {
    const { root } = legacyFixture();
    const plan = planMigration(root);
    expect(plan.fragments.map((f) => `${f.suit} ${f.ref} ${f.action}`)).toEqual(["local notes/style.md copy-as-rule", "lost gone.md unresolved"]);
    const r = await runCli(["migrate"]);
    expect(r.stdout).toContain("claudemd 'gone.md' wasn't found; add it as a rule by hand");
  });

  it("a rerun copies nothing", async () => {
    const { root } = legacyFixture();
    expect((await runCli(["migrate"])).code).toBe(0);
    const lock = readLockV2();
    const again = await runCli(["migrate"]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("copied 0, skipped 6, unreadable 0, unresolved 0;");
    expect(readLockV2()).toEqual(lock);
    expect(applyMigration(planMigration(root))).toEqual({ copied: 0, skipped: 6, unreadable: 0, unresolved: 0 });
  });

  it("--dry-run prints the plan and writes nothing", async () => {
    const { claude } = legacyFixture();
    const before = treeHash(claude);
    const r = await runCli(["migrate", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("suit local: copy");
    expect(r.stdout).toContain("dry run: nothing was written");
    expect(fs.existsSync(suitsDir())).toBe(false);
    expect(fs.existsSync(libraryDir())).toBe(false);
    expect(readLockV2().state).toBe("missing");
    expect(treeHash(claude)).toBe(before);
  });

  it("a skillsets or agentsuit root asks for legacy-migrate first and writes nothing", async () => {
    const { claude } = legacyFixture();
    fs.mkdirSync(path.join(claude, "agentsuit"));
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("run 'suit legacy-migrate' first");
    expect(fs.existsSync(suitsDir())).toBe(false);
  });

  it("an unreadable lock exits 1 before anything is copied", async () => {
    legacyFixture();
    fs.mkdirSync(path.dirname(lockFilePath()), { recursive: true });
    fs.writeFileSync(lockFilePath(), "{not json");
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("is unreadable");
    expect(fs.existsSync(suitsDir())).toBe(false);
    expect(fs.existsSync(libraryDir())).toBe(false);
  });

  it("no legacy root: nothing to migrate, naming the root as ~/… when it is under the home folder", async () => {
    const home = syntheticClaudeHome({});
    legacyHome();
    process.env.STRONGSUIT_LEGACY_HOME = path.join(home, ".claude");
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("nothing to migrate: there is no ~/.claude/strongsuit\n");
  });

  it("reports every entry it leaves out; a suit naming one says so; the rest migrates", async () => {
    const { root } = legacyFixture();
    write(root, {
      "library/delta": "a plain file, not a skill folder\n",
      "library/bad name/SKILL.md": "x\n",
      "library/commands/run.sh": "echo\n",
      "suits/needy/suit.yaml": "name: needy\ncomponents:\n  skills: [alpha, delta]\n",
    });
    fs.mkdirSync(path.join(root, "suits", "empty"));
    const dry = await runCli(["migrate", "--dry-run"]);
    expect(dry.stdout).toContain("skills/delta: left out, not a skill folder");
    expect(dry.stdout).toContain("skills/bad name: left out, a name the library can't hold");
    expect(dry.stdout).toContain("commands/run.sh: left out, not a folder or a .md file");
    expect(dry.stdout).toContain("suit empty: skip, no suit.yaml in its folder");
    expect(dry.stdout).toContain("suit needy: copy (origin local); note: it names what was left out: skills/delta");
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("copied 8, skipped 0, unreadable 4, unresolved 1;");
    expect(loadSuitDoc("needy").manifest.skills).toEqual(["alpha", "delta"]);
    expect(fs.existsSync(path.join(libraryDir(), "skills", "alpha", "SKILL.md"))).toBe(true);
  });

  it.skipIf(!POSIX)("a link its copy would refuse leaves out that one entry, named, in the plan and the run", async () => {
    const { root } = legacyFixture();
    write(root, { "library/gamma/SKILL.md": "gamma\n", "suits/g/suit.yaml": "name: g\ncomponents:\n  skills: [gamma, alpha]\n" });
    fs.symlinkSync(outsideDir(), path.join(root, "library", "gamma", "leak"));
    fs.symlinkSync(path.join(root, "nowhere"), path.join(root, "library", "ghost"));
    const plan = planMigration(root);
    expect(plan.library.filter((e) => e.action === "skip-unreadable").map((e) => `${e.kind}/${e.name}`)).toEqual(["skills/ghost", "skills/gamma"].sort());
    const dry = await runCli(["migrate", "--dry-run"]);
    expect(dry.stdout).toContain("skills/gamma: left out, link 'leak' points outside the source");
    expect(dry.stdout).toContain("skills/ghost: left out, a link that points nowhere");
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("copied 8, skipped 0, unreadable 2, unresolved 1;");
    expect(r.stdout).toContain("suit g: copy (origin local); note: it names what was left out: skills/gamma");
    expect(fs.existsSync(path.join(libraryDir(), "skills", "gamma"))).toBe(false);
    expect(loadSuitDoc("g").manifest.skills).toEqual(["gamma", "alpha"]);
    const again = await runCli(["migrate"]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("copied 0, skipped 7, unreadable 2, unresolved 0;");
  });

  it("OS litter is ignored without a word: alone it is nothing to migrate, beside real entries it prints nothing", async () => {
    const claude = legacyHome();
    const litter = { ".DS_Store": "x", "._alpha": "x", "Thumbs.db": "x", "desktop.ini": "x" };
    const files: Record<string, string> = {};
    for (const [n, b] of Object.entries(litter)) {
      files[`strongsuit/library/${n}`] = b;
      files[`strongsuit/library/commands/${n}`] = b;
      files[`strongsuit/suits/${n}`] = b;
    }
    write(claude, files);
    const alone = await runCli(["migrate"]);
    expect(alone.code).toBe(0);
    expect(alone.stdout).toContain("nothing to migrate:");
    expect(alone.stdout).toContain("holds no suits or library entries");

    write(claude, { "strongsuit/library/alpha/SKILL.md": "a\n", "strongsuit/library/.hidden": "x" });
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    for (const n of Object.keys(litter)) expect(r.stdout).not.toContain(n);
    expect(r.stdout).toContain("skills/.hidden: left out");
    expect(r.stdout).toContain("copied 1, skipped 0, unreadable 1, unresolved 0;");
  });

  it("a taken rule name whose suffixed form is too long is reported, and the suit still migrates", async () => {
    const { claude, root } = legacyFixture();
    const suit = "s".repeat(100);
    const stem = "f".repeat(127 - 101);
    write(claude, { [`a/${stem}.md`]: "one\n", [`b/${stem}.md`]: "two\n" });
    write(root, { [`suits/${suit}/suit.yaml`]: `name: ${suit}\ncomponents:\n  claudemd: [a/${stem}.md, b/${stem}.md]\n` });
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`claudemd 'b/${stem}.md' gives the rule name '${suit}-${stem}', which is taken, and no suffixed name fits the library; add it as a rule by hand`);
    expect(loadSuitDoc(suit).manifest.rules).toEqual([`${suit}-${stem}`]);
    expect((await runCli(["migrate"])).code).toBe(0);
  });

  it("exits 1 when nothing could be read", async () => {
    const claude = legacyHome();
    write(claude, { "strongsuit/library/delta": "not a skill\n" });
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("could be read");
  });

  it("an existing library entry is kept as it is", async () => {
    legacyFixture();
    const mine = writeLibraryFile("skills", "alpha", { "SKILL.md": "mine\n" });
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("skills/alpha: skip, already in the library");
    expect(fs.readFileSync(path.join(mine, "SKILL.md"), "utf8")).toBe("mine\n");
  });

  it("fragment rule names never collide, and a user's rule with other content is never used", async () => {
    const { claude, root } = legacyFixture();
    write(claude, { "other/style.md": "Other style.\n" });
    write(root, { "suits/local/suit.yaml": "name: local\ncomponents:\n  claudemd: [notes/style.md, other/style.md]\n" });
    writeLibraryFile("rules", "x", {});
    fs.writeFileSync(path.join(libraryDir(), "rules", "local-style.md"), "the user's own rule\n");
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(loadSuitDoc("local").manifest.rules).toEqual(["local-style-2", "local-style-3"]);
    expect(fs.readFileSync(path.join(libraryDir(), "rules", "local-style.md"), "utf8")).toBe("the user's own rule\n");
    expect(fs.readFileSync(path.join(libraryDir(), "rules", "local-style-2.md"), "utf8")).toBe(FRAGMENT);
    expect(fs.readFileSync(path.join(libraryDir(), "rules", "local-style-3.md"), "utf8")).toBe("Other style.\n");
  });

  it("a fragment whose rule name the library can't hold says so", async () => {
    const { claude, root } = legacyFixture();
    const long = "s".repeat(100);
    write(claude, { [`${"f".repeat(40)}.md`]: "x\n" });
    write(root, { [`suits/${long}/suit.yaml`]: `name: ${long}\ncomponents:\n  claudemd: [${"f".repeat(40)}.md]\n` });
    const r = await runCli(["migrate"]);
    expect(r.stdout).toMatch(/claudemd 'f+\.md' gives the rule name 's+-f+', which the library can't hold; add it as a rule by hand/);
    expect(r.stdout).not.toMatch(/f+\.md' wasn't found/);
  });

  it("an interrupted run (origin written, no suit file) is resumed; another lock entry is left alone", async () => {
    const { root } = legacyFixture();
    recordLocalOrigin("local", "migrate");
    recordLocalOrigin("lost", "suit new");
    const plan = planMigration(root);
    expect(plan.suits.map((x) => `${x.name} ${x.action}`)).toEqual(["inst copy", "local copy", "lost skip-exists"]);
    const r = await runCli(["migrate"]);
    expect(r.code).toBe(0);
    expect(loadSuitDoc("local").manifest.rules).toEqual(["local-style"]);
    expect(entry("local")).toMatchObject({ revision: 0, origin: { kind: "local", createdBy: "migrate" } });
    expect(entry("lost")!.origin).toEqual({ kind: "local", createdBy: "suit new" });
    expect(fs.existsSync(path.join(suitsDir(), "lost"))).toBe(false);
  });
});
