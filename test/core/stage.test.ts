import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IntegrityResolver } from "../../src/core/deps/resolve.js";
import { sha256Hex } from "../../src/core/hash.js";
import { defaultStrongsuitCache, depsDir, lockFilePath, stagingDir } from "../../src/core/home.js";
import { loadSnapshot } from "../../src/core/snapshot.js";
import { ManifestError } from "../../src/core/manifest/types.js";
import { SECRET_IN_COMMAND, SECRET_IN_HOOK } from "../../src/core/launch-rules.js";
import { discardStage, LiteralSecretError, stageSuit } from "../../src/core/stage.js";
import { TreeError, treeHash, walkTree } from "../../src/core/tree.js";
import { fakeResolver, outsideDir, reviewedLocal, useTempHome, writeLibraryFile, writeSuit } from "./helpers.js";

/** C12: ENOENT-safe "nothing staged". */
function staged(): string[] {
  return fs.existsSync(stagingDir()) ? fs.readdirSync(stagingDir()) : [];
}

/** A quarantine root: `<root>/suit.yaml` plus `<root>/<kind>/<name>/…`. */
function writeQuarantine(yaml: string, files: Record<string, string> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-q-"));
  fs.writeFileSync(path.join(root, "suit.yaml"), yaml);
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return root;
}

describe("stageSuit", () => {
  const home = useTempHome();

  it("staged bytes are what was hashed, even if the library changes afterwards (Review Focus 5)", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "reviewed" });
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    fs.writeFileSync(path.join(root, "SKILL.md"), "injected");
    expect(fs.readFileSync(path.join(st.trees["skills:s"].root, "SKILL.md"), "utf8")).toBe("reviewed");
    expect(st.trees["skills:s"].hash).toBe(treeHash(walkTree(st.trees["skills:s"].root)));
    expect(st.trees["skills:s"]).toMatchObject({ kind: "skills", name: "s" });
    expect(st.trees["skills:s"].entries).toEqual([
      { path: "SKILL.md", type: "file", mode: "644", sha256: sha256Hex("reviewed"), size: 8 },
    ]);
    expect(path.dirname(st.dir)).toBe(stagingDir());
    expect(st.trees["skills:s"].root.startsWith(st.dir + path.sep)).toBe(true);
    expect(st).toMatchObject({ suit: "t", origin: "local", inactive: [], deps: [] });
    expect(st.sourceManifestHash).toBe(sha256Hex(fs.readFileSync(path.join(home(), "suits", "t", "suit.yaml"))));
  });

  it("stages single-file components, nested dirs, exec bits and inner links", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "x", "bin/run.sh": "#!/bin/sh\n" });
    const root = path.join(home(), "library", "skills", "s");
    fs.chmodSync(path.join(root, "bin", "run.sh"), 0o755);
    fs.symlinkSync("SKILL.md", path.join(root, "alias.md"));
    fs.mkdirSync(path.join(home(), "library", "rules"), { recursive: true });
    fs.writeFileSync(path.join(home(), "library", "rules", "r.md"), "rule");
    writeSuit("t", "version: 2\nname: t\nskills: [s]\nrules: [r]\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    const s = st.trees["skills:s"];
    expect(s.entries.map((e) => [e.path, e.type])).toEqual([
      ["SKILL.md", "file"],
      ["alias.md", "symlink"],
      ["bin", "dir"],
      ["bin/run.sh", "file"],
    ]);
    expect(fs.readlinkSync(path.join(s.root, "alias.md"))).toBe("SKILL.md");
    if (process.platform !== "win32") expect(s.entries[3].mode).toBe("755");
    expect(s.hash).toBe(treeHash(walkTree(s.root)));
    const r = st.trees["rules:r"];
    expect(fs.readFileSync(r.root, "utf8")).toBe("rule");
    expect(r.entries).toEqual([{ path: "r.md", type: "file", mode: "644", sha256: sha256Hex("rule"), size: 4 }]);
    expect(r.hash).toBe(treeHash(walkTree(r.root)));
  });

  it("stages from a quarantine root", async () => {
    const q = writeQuarantine("version: 2\nname: t\nskills: [s]\n", { "skills/s/SKILL.md": "q" });
    try {
      const st = await stageSuit("t", { kind: "quarantine", root: q }, "remote", fakeResolver);
      expect(fs.readFileSync(path.join(st.trees["skills:s"].root, "SKILL.md"), "utf8")).toBe("q");
      expect(st.sourceManifestHash).toBe(sha256Hex(fs.readFileSync(path.join(q, "suit.yaml"))));
      expect(st.origin).toBe("remote");
    } finally {
      fs.rmSync(q, { recursive: true, force: true });
    }
  });

  it("a quarantine may not use adopted root links", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-out-"));
    fs.writeFileSync(path.join(outside, "SKILL.md"), "host file");
    const q = writeQuarantine("version: 2\nname: t\nskills: [s]\n");
    fs.mkdirSync(path.join(q, "skills"));
    fs.symlinkSync(outside, path.join(q, "skills", "s"));
    try {
      await expect(stageSuit("t", { kind: "quarantine", root: q }, "remote", fakeResolver)).rejects.toThrow(TreeError);
      await expect(stageSuit("t", { kind: "quarantine", root: q }, "remote", fakeResolver)).rejects.toThrow(
        /component root is a link/,
      );
      expect(staged()).toEqual([]);
    } finally {
      fs.rmSync(q, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a quarantine manifest whose name doesn't match", async () => {
    const q = writeQuarantine("version: 2\nname: other\n");
    try {
      await expect(stageSuit("t", { kind: "quarantine", root: q }, "remote", fakeResolver)).rejects.toThrow(ManifestError);
      expect(staged()).toEqual([]);
    } finally {
      fs.rmSync(q, { recursive: true, force: true });
    }
  });

  it("an escaping link in a component is refused and the staging dir is cleaned up (Review Focus 1)", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    fs.symlinkSync("../../../suits", path.join(root, "leak"));
    writeLibraryFile("skills", "a", { "SKILL.md": "a" });
    writeSuit("t", "version: 2\nname: t\nskills: [a, s]\n");
    await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(/escapes the component/);
    expect(staged()).toEqual([]);
  });

  it("remote literal secret throws before copying; local inactivates and redacts (Review Focus 3)", async () => {
    writeSuit("t", "version: 2\nname: t\nmcp:\n  a: {command: node, env: {API_TOKEN: canary123}}\n");
    await expect(stageSuit("t", { kind: "library" }, "unknown", fakeResolver)).rejects.toThrow(LiteralSecretError);
    await expect(stageSuit("t", { kind: "library" }, "remote", fakeResolver)).rejects.toMatchObject({
      paths: ["mcp.a.env.API_TOKEN"],
    });
    expect(staged()).toEqual([]);
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.inactive).toEqual([{ key: "mcp:a", reason: expect.stringContaining("mcp.a.env.API_TOKEN") }]);
    expect(st.manifest.mcp).toEqual({});
    expect(st.warnings.some((w) => w.includes("mcp.a.env.API_TOKEN"))).toBe(true);
    expect(JSON.stringify(st)).not.toContain("canary123");
  });

  it("a literal secret in a hook removes that hook and keeps whether it was required (C10)", async () => {
    writeSuit(
      "t",
      "version: 2\nname: t\nhooks:\n  - {event: stop, command: 'curl -H \"Authorization: Bearer canary123\" x'}\n  - {event: stop, command: jq ., optional: true}\n",
    );
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.inactive).toEqual([{ key: expect.stringMatching(/^hook:[0-9a-f]{16}$/), reason: expect.stringContaining("hooks[0].command"), required: true }]);
    expect(st.manifest.hooks).toEqual([{ event: "stop", command: "jq .", optional: true }]);
    expect(st.deps.map((d) => d.owner)).toEqual([expect.stringMatching(/^hook:/)]);
    expect(st.deps[0]).toMatchObject({ kind: "host", spec: "jq", resolvedPath: "/usr/bin/jq" });
    expect(JSON.stringify(st)).not.toContain("canary123");
  });

  it("a literal secret in an x- block inactivates the whole block", async () => {
    writeSuit("t", "version: 2\nname: t\nx-claude:\n  env: {GITHUB_TOKEN: canary123}\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.inactive).toEqual([{ key: "x:claude", reason: expect.stringContaining("x-claude.env.GITHUB_TOKEN") }]);
    expect(st.manifest.x).toEqual({});
    expect(JSON.stringify(st)).not.toContain("canary123");
  });

  it("unpinned or unknown-form deps inactivate only their owner", async () => {
    writeSuit("t", "version: 2\nname: t\nmcp:\n  a: {command: npx, args: [gh-mcp@next]}\n  b: {command: node, args: [--version]}\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.inactive.map((i) => i.key)).toEqual(["mcp:a"]);
    expect(st.inactive[0].reason).toContain("gh-mcp");
    expect(st.deps.find((d) => d.owner === "mcp:b")).toMatchObject({ resolvedPath: "/usr/bin/node" });
    // Dependency-inactive owners stay in the manifest, so review can show them.
    expect(Object.keys(st.manifest.mcp).sort()).toEqual(["a", "b"]);
  });

  it("prefetches pinned packages into depsDir(), outside the stage", async () => {
    writeSuit("t", "version: 2\nname: t\nmcp:\n  a: {command: npx, args: [-y, gh-mcp@1.2.3]}\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver, { allowYoungDeps: true, now: new Date() });
    expect(st.inactive).toEqual([]);
    const dep = st.deps.find((d) => d.kind === "npm");
    expect(dep).toMatchObject({ status: "pinned", owner: "mcp:a", artifact: { id: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    expect(fs.existsSync(path.join(depsDir(), dep!.artifact!.id))).toBe(true);
    expect(fs.readdirSync(st.dir)).not.toContain("deps");
  });

  it("a script an interpreter runs from a suit tree is no record: the tree hash covers it (D5)", async () => {
    const root = writeLibraryFile("skills", "s", { "SKILL.md": "x", "run.sh": "echo\n" });
    writeSuit("t", `version: 2\nname: t\nskills: [s]\nhooks:\n  - {event: stop, command: ${JSON.stringify(`bash '${path.join(root, "run.sh")}'`)}}\n`);
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.deps.map((d) => [d.kind, d.spec])).toEqual([["host", "bash"]]);
    expect(st.inactive).toEqual([]);
  });

  it.each(["${CLAUDE_PROJECT_DIR}/.claude/hooks/x.sh", "jq . ${VAR:-x}", "curl -H ${API_TOKEN} x"])(
    "a ${NAME} or shell ${…} form in a required hook is shell text: active and approved as text (R19): %s",
    async (line) => {
      const { outcome } = await reviewedLocal("h", `hooks:\n  - {event: stop, command: ${JSON.stringify(line)}}\n`, {});
      expect(outcome.inactive).toEqual([]);
      const st = await stageSuit("h", { kind: "library" }, "local", fakeResolver);
      expect(st.manifest.hooks[0].command).toBe(line);
      expect(st.inactive).toEqual([]);
    },
  );

  it("a secret reference in args makes the server inactive", async () => {
    const { outcome } = await reviewedLocal("s", "mcp:\n  a:\n    command: srv\n    args: ['--token', '${API_TOKEN}']\n", {});
    expect(outcome.inactive).toEqual([{ key: "mcp:a", reason: SECRET_IN_COMMAND }]);
  });

  it("a secret reference in command or cwd makes the server inactive; one in env doesn't", async () => {
    writeSuit(
      "t",
      "version: 2\nname: t\nmcp:\n  a: {command: '${BIN}'}\n  b: {command: srv, cwd: '/opt/${DIR}'}\n  c: {command: srv, env: {TOKEN: '${API_TOKEN}'}}\n",
    );
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.inactive).toEqual([
      { key: "mcp:a", reason: SECRET_IN_COMMAND },
      { key: "mcp:b", reason: SECRET_IN_COMMAND },
    ]);
  });

  it("a hook line with a keychain reference refuses the suit when required, and is inactive when optional (C10, R19)", async () => {
    writeSuit("t", "version: 2\nname: t\nhooks:\n  - {event: stop, command: 'curl -H ${keychain:svc} x'}\n");
    await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(`${SECRET_IN_HOOK}; a required hook can't be left out`);
    expect(staged()).toEqual([]);
    writeSuit("t", "version: 2\nname: t\nhooks:\n  - {event: stop, command: 'curl -H ${keychain:svc} x', optional: true}\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.inactive).toEqual([{ key: `hook:${st.hookIds[0]}`, reason: SECRET_IN_HOOK, required: false }]);
  });

  it("a resolver failure removes the staging dir", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    writeSuit("t", "version: 2\nname: t\nskills: [s]\nmcp:\n  b: {command: node}\n");
    const boom: IntegrityResolver = {
      async resolve() {
        throw new Error("boom");
      },
    };
    await expect(stageSuit("t", { kind: "library" }, "local", boom)).rejects.toThrow("boom");
    expect(staged()).toEqual([]);
  });

  it("a missing component is inactive, not a crash", async () => {
    writeSuit("t", "version: 2\nname: t\nskills: [ghost]\n");
    expect((await stageSuit("t", { kind: "library" }, "local", fakeResolver)).inactive).toEqual([
      { key: "skills:ghost", reason: "not in library" },
    ]);
  });

  it("refuses x-block file references", async () => {
    writeSuit("t", "version: 2\nname: t\nx-claude:\n  file: suit.yaml\n");
    await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(/can't reference files/);
    expect(staged()).toEqual([]);
  });

  it("refuses x-block references to library paths, but not plain values", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    writeSuit("t", "version: 2\nname: t\nx-codex:\n  nested: [{p: skills/s/SKILL.md}]\n");
    await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(ManifestError);
    writeSuit("t", "version: 2\nname: t\nx-codex:\n  model: gpt-5\n  n: 3\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.manifest.x).toEqual({ codex: { model: "gpt-5", n: 3 } });
  });

  it("discardStage removes the stage and nothing else", async () => {
    writeLibraryFile("skills", "s", { "SKILL.md": "x" });
    writeSuit("t", "version: 2\nname: t\nskills: [s]\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    discardStage(st);
    expect(staged()).toEqual([]);
    expect(fs.existsSync(path.join(home(), "library", "skills", "s", "SKILL.md"))).toBe(true);
    expect(() => discardStage({ ...st, dir: path.join(home(), "library") })).toThrow(/not a staging dir/);
    expect(fs.existsSync(path.join(home(), "library"))).toBe(true);
  });

  it("refuses absolute and ~/ x- paths into the suit dir, the strongsuit home or a quarantine; allows host paths", async () => {
    const run = writeLibraryFile("skills", "s", { "SKILL.md": "x", "run.sh": "echo\n" });
    const cases = [
      path.join(run, "run.sh"),
      path.join(home(), "library", "skills", "s", "not-there.sh"),
      path.join(home(), "suits", "t", "suit.yaml"),
      path.join(home(), "deps", "abc", "bin.js"),
      "~/.strongsuit/library/skills/s/run.sh",
    ];
    for (const ref of cases) {
      writeSuit("t", `version: 2\nname: t\nx-claude:\n  statusLine: {command: ${JSON.stringify(ref)}}\n`);
      await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver), ref).rejects.toThrow(
        /x-claude\.statusLine\.command: x-blocks can't reference files/,
      );
    }
    expect(staged()).toEqual([]);
    // D7: the cache, outside the home here, is strongsuit's too.
    process.env.STRONGSUIT_CACHE = outsideDir();
    writeSuit("t", `version: 2\nname: t\nx-claude:\n  statusLine: {command: ${JSON.stringify(path.join(depsDir(), "abc", "bin.js"))}}\n`);
    await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(/x-blocks can't reference files/);
    // R25: and the default cache, when STRONGSUIT_CACHE points elsewhere.
    const xdg = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = outsideDir();
      writeSuit("t", `version: 2\nname: t\nx-claude:\n  statusLine: {command: ${JSON.stringify(path.join(defaultStrongsuitCache(), "deps", "abc", "bin.js"))}}\n`);
      await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(/x-blocks can't reference files/);
    } finally {
      if (xdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = xdg;
    }
    writeSuit("t", "version: 2\nname: t\nx-claude:\n  statusLine: {command: /usr/bin/env}\n");
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.manifest.x).toEqual({ claude: { statusLine: { command: "/usr/bin/env" } } });
  });

  it("refuses an absolute x- path into the quarantine root", async () => {
    const q = writeQuarantine("version: 2\nname: t\n");
    fs.writeFileSync(path.join(q, "suit.yaml"), `version: 2\nname: t\nx-codex:\n  p: ${JSON.stringify(path.join(q, "evil.sh"))}\n`);
    try {
      await expect(stageSuit("t", { kind: "quarantine", root: q }, "remote", fakeResolver)).rejects.toThrow(/x-codex\.p: x-blocks/);
      expect(staged()).toEqual([]);
    } finally {
      fs.rmSync(q, { recursive: true, force: true });
    }
  });

  it("a long x- string is not a file reference, and a refusal never shows the value", async () => {
    const long = "w".repeat(300);
    writeSuit("t", `version: 2\nname: t\nx-claude:\n  prompt: ${long}\n`);
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.manifest.x).toEqual({ claude: { prompt: long } });
    const ref = path.join(home(), "library", long, long);
    writeSuit("t", `version: 2\nname: t\nx-claude:\n  p: ${JSON.stringify(ref)}\n`);
    const err = await stageSuit("t", { kind: "library" }, "local", fakeResolver).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(ManifestError);
    expect(err!.message).not.toContain(long);
  });

  it("hooks made inactive by an unpinned dependency keep required true or false", async () => {
    writeSuit(
      "t",
      "version: 2\nname: t\nhooks:\n  - {event: stop, command: npx gh-hook@next}\n  - {event: stop, command: npx other-hook@next, optional: true}\n",
    );
    const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
    expect(st.inactive).toEqual([
      { key: expect.stringMatching(/^hook:/), reason: expect.stringContaining("gh-hook"), required: true },
      { key: expect.stringMatching(/^hook:/), reason: expect.stringContaining("other-hook"), required: false },
    ]);
    expect(st.inactive[0].reason).toContain("unpinned");
    expect(st.manifest.hooks).toHaveLength(2);
  });

  describe("the owned-root check is case-, link- and dot-dot-safe", () => {
    const insensitive = process.platform === "darwin" || process.platform === "win32";
    let outside = "";
    beforeEach(() => {
      writeLibraryFile("skills", "s", { "SKILL.md": "x", "run.sh": "echo\n" });
      outside = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-link-"));
      fs.symlinkSync(path.join(home(), "library"), path.join(outside, "lib"));
      fs.symlinkSync(path.join(home(), "library", "skills", "s"), path.join(outside, "s"));
      // Broken links: the targets don't exist (yet).
      fs.symlinkSync(path.join(home(), "library", "newdir"), path.join(outside, "dangle"));
      fs.symlinkSync(path.join(outside, "nowhere"), path.join(outside, "gone"));
    });
    afterEach(() => {
      fs.rmSync(outside, { recursive: true, force: true });
    });
    const upHome = () => path.join(path.dirname(home()), path.basename(home()).toUpperCase());
    const refused: [string, () => string, boolean][] = [
      ["missing file through an outside link", () => path.join(outside, "lib", "skills", "s", "missing.sh"), true],
      ["existing file through an outside link", () => path.join(outside, "lib", "skills", "s", "run.sh"), true],
      ["'..' after a link, existing file", () => `${outside}/s/../../skills/s/run.sh`, true],
      ["'..' after a link, missing file", () => `${outside}/s/../../skills/s/nope.sh`, true],
      ["a file behind a broken link into the home", () => path.join(outside, "dangle", "x.sh"), true],
      ["a broken link into the home", () => path.join(outside, "dangle"), true],
      ["a broken link to a missing outside path", () => path.join(outside, "gone", "x.sh"), true],
      ["'..' in a ~/ path", () => "~/.claude/skills/x/../../rules/r.md", true],
      ["'..' in a plain absolute path", () => "/usr/bin/../bin/env", true],
      ["case variant into the library", () => path.join(upHome(), "library", "skills", "s", "run.sh"), insensitive],
      ["case variant, missing", () => path.join(upHome(), "LIBRARY", "skills", "s", "missing.sh"), insensitive],
      ["~/.STRONGSUIT", () => "~/.STRONGSUIT/library/skills/s/run.sh", insensitive],
      ["~/.StrongSuit", () => "~/.StrongSuit/x", insensitive],
    ];
    it.each(refused.filter(([, , on]) => on).map(([label, ref]) => [label, ref] as const))("refuses %s", async (_label, ref) => {
      writeSuit("t", `version: 2\nname: t\nx-claude:\n  statusLine: {command: ${JSON.stringify(ref())}}\n`);
      await expect(stageSuit("t", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(
        /x-claude\.statusLine\.command: (x-blocks can't reference files|an absolute x- path can't contain '\.\.'|an x- path can't go through a broken link)/,
      );
      expect(staged()).toEqual([]);
    });
    it("still allows /usr/bin/env", async () => {
      writeSuit("t", "version: 2\nname: t\nx-claude:\n  statusLine: {command: /usr/bin/env}\n");
      expect((await stageSuit("t", { kind: "library" }, "local", fakeResolver)).manifest.x).toEqual({
        claude: { statusLine: { command: "/usr/bin/env" } },
      });
    });
  });

  it("a YAML error names the line and column, never the source text (library and quarantine)", async () => {
    const yaml = "version: 2\nname: t\nenv: sk-live-SECRETVALUE123: x\n";
    writeSuit("t", yaml);
    const q = writeQuarantine(yaml);
    try {
      for (const src of [{ kind: "library" as const }, { kind: "quarantine" as const, root: q }]) {
        const err = await stageSuit("t", src, "local", fakeResolver).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ManifestError);
        expect((err as Error).message).toMatch(/invalid YAML at line 3, column \d+/);
        expect((err as Error).message).not.toContain("SECRETVALUE");
      }
    } finally {
      fs.rmSync(q, { recursive: true, force: true });
    }
    expect(staged()).toEqual([]);
  });

  describe("final-review fixes", () => {
    const TOKEN = `ghp_${"x".repeat(36)}`;
    const q = (v: string): string => JSON.stringify(v);

    it("a component file carrying a token: local → that component inactive, naming the file, never written; remote/unknown → refused (I1)", async () => {
      writeLibraryFile("skills", "leaky", { "SKILL.md": "x", "notes/key.txt": `token ${TOKEN}\n` });
      writeLibraryFile("skills", "clean", { "SKILL.md": "fine" });
      writeSuit("t", "version: 2\nname: t\nskills: [leaky, clean]\n");
      const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
      expect(Object.keys(st.trees)).toEqual(["skills:clean"]);
      const held = st.inactive.find((i) => i.key === "skills:leaky");
      expect(held?.reason).toContain("skills:leaky/notes/key.txt");
      expect(st.warnings.join("\n")).toContain("a token in the file skills:leaky/notes/key.txt");
      expect(JSON.stringify(st)).not.toContain(TOKEN);
      expect(fs.existsSync(path.join(st.dir, "skills", "leaky"))).toBe(false);
      discardStage(st);
      for (const origin of ["remote", "unknown"] as const) {
        const err = await stageSuit("t", { kind: "library" }, origin, fakeResolver).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(LiteralSecretError);
        expect((err as LiteralSecretError).paths).toEqual(["skills:leaky/notes/key.txt"]);
        expect((err as Error).message).not.toContain(TOKEN);
      }
      expect(staged()).toEqual([]);

      // Reviewed: the component is left out, and neither the lock nor the snapshot holds the token.
      fs.rmSync(path.join(home(), "suit.lock"), { force: true });
      const { outcome } = await reviewedLocal("t2", "skills: [leaky, clean]\n", {});
      expect(outcome.inactive.find((i) => i.key === "skills:leaky")?.reason).toContain("skills:leaky/notes/key.txt");
      expect(fs.readFileSync(lockFilePath(), "utf8")).not.toContain(TOKEN);
      expect(JSON.stringify(loadSnapshot(outcome.snapshot).body)).not.toContain(TOKEN);
    });

    it("a token in a file name counts too, and is redacted from every message and the lock (I1)", async () => {
      const root = writeLibraryFile("skills", "named", { "SKILL.md": "x" });
      fs.writeFileSync(path.join(root, `${TOKEN}.md`), "x");
      writeLibraryFile("skills", "dirnamed", { "SKILL.md": "x", [`${TOKEN}/notes.md`]: "x" });
      writeSuit("t", "version: 2\nname: t\nskills: [named, dirnamed]\n");
      const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
      expect(st.trees["skills:named"]).toBeUndefined();
      expect(st.inactive.map((i) => i.key)).toEqual(["skills:named", "skills:dirnamed"]);
      expect(st.inactive.map((i) => i.reason)).toEqual([
        "a token in the file skills:named/<token>.md; remove it",
        "a token in the file skills:dirnamed/<token>; remove it",
      ]);
      expect(st.inactive.map((i) => i.reason).join("\n")).not.toContain(TOKEN);
      expect(st.warnings.join("\n")).toContain("skills:named/<token>.md");
      expect(st.warnings.join("\n")).not.toContain(TOKEN);
      discardStage(st);

      // Remote: neither the error's message nor its paths carry the token.
      const err = await stageSuit("t", { kind: "library" }, "remote", fakeResolver).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(LiteralSecretError);
      expect((err as Error).message).not.toContain(TOKEN);
      expect((err as LiteralSecretError).paths.join("\n")).not.toContain(TOKEN);
      expect((err as LiteralSecretError).paths).toEqual(["skills:named/<token>.md", "skills:dirnamed/<token>"]);

      // Local, reviewed: the written suit.lock bytes don't carry it either.
      fs.rmSync(lockFilePath(), { force: true });
      const { outcome } = await reviewedLocal("t3", "skills: [named, dirnamed]\n", {});
      expect(outcome.inactive.map((i) => i.key)).toEqual(["skills:named", "skills:dirnamed"]);
      expect(fs.readFileSync(lockFilePath()).toString("latin1")).not.toContain(TOKEN);
      expect(JSON.stringify(outcome)).not.toContain(TOKEN);
    });

    it("an MCP server or optional hook that breaks a launch rule is inactive; a required hook refuses the stage (I2)", async () => {
      writeLibraryFile("skills", "s", { "SKILL.md": "x" });
      const yaml = [
        "version: 2",
        "name: t",
        "skills: [s]",
        "mcp:",
        "  rel: {command: jq, cwd: rel/dir}",
        "  dots: {command: jq, cwd: /opt/../etc}",
        `  lib: {command: jq, cwd: ${q(path.join(home(), "library", "skills"))}}`,
        `  home: {command: jq, cwd: ${q(path.join(home(), "suits"))}}`,
        "  reserved: {command: jq, args: ['${STRONGSUIT_ARTIFACT}/x']}",
        "  twonpm: {command: npx, args: ['-y', 'a@1.0.0', '-p', 'b@1.0.0']}",
        "  dash: {command: bunx, args: ['a@1.0.0', '--', '--x']}",
        "  ok: {command: jq, cwd: /tmp}",
        "hooks:",
        "  - {event: stop, command: 'echo ${STRONGSUIT_SESSION_ID}', optional: true}",
        "",
      ].join("\n");
      writeSuit("t", yaml);
      const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
      const reasons = Object.fromEntries(st.inactive.map((i) => [i.key, i.reason]));
      expect(reasons["mcp:rel"]).toBe("cwd 'rel/dir' must be absolute");
      expect(reasons["mcp:dots"]).toContain("can't contain '..'");
      expect(reasons["mcp:lib"]).toContain("is in the library but outside the suit's trees");
      expect(reasons["mcp:home"]).toContain("is inside the strongsuit home");
      expect(reasons["mcp:reserved"]).toContain("args[0] uses the reserved name");
      expect(reasons["mcp:dash"]).toContain("can't tell whether bunx passes the '--'");
      expect(reasons["mcp:ok"]).toBeUndefined();
      const hookKey = `hook:${st.hookIds[0]}`;
      expect(reasons[hookKey]).toContain("command uses the reserved name");
      expect(st.inactive.find((i) => i.key === hookKey)?.required).toBe(false);
      discardStage(st);

      writeSuit("r", "version: 2\nname: r\nhooks:\n  - {event: stop, command: 'echo ${STRONGSUIT_SESSION_ID}'}\n");
      await expect(stageSuit("r", { kind: "library" }, "local", fakeResolver)).rejects.toThrow(/required hook hook:\S+: command uses the reserved name/);
      expect(staged()).toEqual([]);
    });

    it("argv words and env values in the library outside the suit's trees or elsewhere in the home are inactive; in a tree or outside the home they pass (I5b)", async () => {
      const mine = writeLibraryFile("skills", "mine", { "SKILL.md": "x", "data.json": "{}" });
      writeLibraryFile("skills", "other", { "SKILL.md": "x", "data.json": "{}" });
      const other = path.join(home(), "library", "skills", "other", "data.json");
      const elsewhere = path.join(outsideDir(), "data.json");
      const yaml = [
        "version: 2",
        "name: t",
        "skills: [mine]",
        "mcp:",
        `  argOther: {command: jq, args: [${q(other)}]}`,
        `  optOther: {command: jq, args: [${q(`--data=${other}`)}]}`,
        `  envHome: {command: jq, env: {DATA: ${q(path.join(home(), "suits", "x"))}}}`,
        `  fine: {command: jq, args: [${q(path.join(mine, "data.json"))}, ${q(elsewhere)}, '~/not-strongsuit/x'], env: {DATA: ${q(path.join(mine, "data.json"))}}}`,
        "hooks:",
        `  - {event: stop, command: ${q(`jq . '${other}'`)}, optional: true}`,
        "",
      ].join("\n");
      writeSuit("t", yaml);
      const st = await stageSuit("t", { kind: "library" }, "local", fakeResolver);
      const reasons = Object.fromEntries(st.inactive.map((i) => [i.key, i.reason]));
      expect(reasons["mcp:argOther"]).toBe(`args[0] '${other}' is in skills:other, which the suit doesn't have`);
      expect(reasons["mcp:optOther"]).toBe(`args[0] '${other}' is in skills:other, which the suit doesn't have`);
      expect(reasons["mcp:envHome"]).toContain("env DATA");
      expect(reasons["mcp:envHome"]).toContain("is inside the strongsuit home");
      expect(reasons["mcp:fine"]).toBeUndefined();
      expect(reasons[`hook:${st.hookIds[0]}`]).toContain("is in skills:other, which the suit doesn't have");
      discardStage(st);

      writeSuit("r", `version: 2\nname: r\nhooks:\n  - {event: stop, command: ${q(`jq . '${other}'`)}}\n`);
      await expect(stageSuit("r", { kind: "library" }, "local", fakeResolver)).rejects.toThrow("a required hook can't be left out");
    });
  });
});
