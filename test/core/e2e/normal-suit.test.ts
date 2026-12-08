/**
 * The user outcome end to end (plan Task 17), through the real CLI
 * (`runCli`: `main(argv)` with a prompter that counts prompts). The npm and
 * PyPI copies the resolver hands out are `fixture-server.mjs`, and the
 * `claude` on `PATH` is `fake-claude.mjs`, which starts every stdio server
 * and runs `SessionStart` hooks: no network, no model. Every spawn has a
 * hard timeout.
 *
 * It replays the proposal's table: a new suit with four servers, a hook and
 * permissions asks once; a skill edit asks nothing; an added server asks
 * once for itself only; the owner's own hook is listed; a newer Claude
 * launches with the checked-on note.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { DepRecord } from "../../../src/core/deps/detect.js";
import type { IntegrityResolver } from "../../../src/core/deps/resolve.js";
import { depsDir, libraryDir, suitsDir } from "../../../src/core/home.js";
import { publishDir } from "../../../src/core/publish.js";
import { treeHash, walkTree } from "../../../src/core/tree.js";
import { fakeResolver, FIXTURE_SERVER_MJS, outsideDir, runCli, syntheticClaudeHome, useTempHome, withFakeClaudeOnPath, writeLibraryFile } from "../helpers.js";

useTempHome();

const T = 120_000;

/** A copy of `fixture-server.mjs` as the package's prefetched copy (entry `server.mjs`, executable). */
function fixtureCopy(dep: DepRecord): DepRecord {
  fs.mkdirSync(depsDir(), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(depsDir(), ".tmp-"));
  fs.copyFileSync(FIXTURE_SERVER_MJS, path.join(tmp, "server.mjs"));
  fs.chmodSync(path.join(tmp, "server.mjs"), 0o755);
  const hash = treeHash(walkTree(tmp, { recordExternalLinks: true }));
  const id = hash.slice(0, 32);
  publishDir(tmp, path.join(depsDir(), id), (d) => treeHash(walkTree(d, { recordExternalLinks: true })) === hash);
  return { ...dep, artifact: { id, treeHash: hash, entry: "server.mjs" } };
}

/** `fakeResolver`, except that each prefetched npm or PyPI copy is a runnable fixture server. */
const fixtureResolver: IntegrityResolver = {
  async resolve(deps, opts) {
    const out = await fakeResolver.resolve(deps, opts);
    return out.map((d) => (opts.mode === "prefetch" && (d.kind === "npm" || d.kind === "pypi") && d.artifact !== undefined ? fixtureCopy(d) : d));
  },
};

const lines = (file: string): Record<string, any>[] =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));

/** The item keys a batch prompt names, sorted: `Approve all <n> (<k1>, <k2>…)?` or `Approve <k>?`. */
function promptKeys(prompt: string): string[] {
  const m = /^Approve (?:all \d+ \((.*)\)|(.*))\?$/.exec(prompt);
  if (m === null) throw new Error(`not an approval prompt: ${prompt}`);
  return (m[1] ?? m[2]).split(", ").sort();
}

describe.skipIf(process.platform === "win32")("a normal suit, end to end", () => {
  it(
    "asks once for a new suit, nothing after a skill edit, once for an added server; lists the owner's hook; runs a newer claude",
    async () => {
      const work = outsideDir();
      const prevCwd = process.cwd();
      process.chdir(work);
      onTestFinished(() => process.chdir(prevCwd));
      syntheticClaudeHome({
        ".claude/settings.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } }),
      });
      const { logFile, markers } = withFakeClaudeOnPath();
      const run = async (answers: boolean[]) => {
        fs.writeFileSync(markers, "");
        const r = await runCli(["run", "coding"], { tty: true, answers, resolver: fixtureResolver });
        return { ...r, started: lines(markers).map((m) => m.name as string).sort() };
      };

      // The owner's skills are in the library; `suit new` makes the suit.
      writeLibraryFile("skills", "alpha", { "SKILL.md": "---\nname: alpha\ndescription: alpha skill\n---\nalpha body\n" });
      writeLibraryFile("skills", "beta", { "SKILL.md": "---\nname: beta\ndescription: beta skill\n---\nbeta body\n" });
      const created = await runCli(["new", "coding", "--skills", "alpha,beta"]);
      expect(created.code).toBe(0);

      // Four servers (npm, PyPI, a local program behind env, an own program), a hook and permissions.
      const tmp = outsideDir();
      const local = path.join(tmp, "local-server.mjs");
      const own = path.join(tmp, "own-server.mjs");
      for (const p of [local, own]) {
        fs.copyFileSync(FIXTURE_SERVER_MJS, p);
        fs.chmodSync(p, 0o755);
      }
      const hookMarker = path.join(tmp, "hook-ran");
      const suitYaml = path.join(suitsDir(), "coding", "suit.yaml");
      const servers = [
        "mcp:",
        "  fetch: {command: npx, args: [-y, pkg, fetch]}",
        "  fs: {command: uvx, args: [pkg, fs]}",
        `  local: {command: env, args: [FOO=1, node, '${local}', local]}`,
        `  own: {command: '${own}', args: [own]}`,
      ];
      const rest = [`hooks:`, `  - {event: session_start, command: "touch '${hookMarker}'"}`, "permissions: {shell: prompt, tool_deny: [WebFetch]}"];
      fs.appendFileSync(suitYaml, [...servers, ...rest].join("\n") + "\n");

      // The first run: exactly one prompt, naming the four servers and the hook; all four start; the hook runs.
      const first = await run([true]);
      expect(first.code, first.stderr).toBe(0);
      expect(first.prompts).toHaveLength(1);
      // A hook's key is its stable occurrence id (Task 8), not its position.
      const keys = promptKeys(first.prompts[0]);
      expect(keys.filter((k) => k.startsWith("mcp:"))).toEqual(["mcp:fetch", "mcp:fs", "mcp:local", "mcp:own"]);
      expect(keys.filter((k) => !k.startsWith("mcp:"))).toEqual([expect.stringMatching(/^hook:[0-9a-f]{16}$/)]);
      expect(first.started).toEqual(["fetch", "fs", "local", "own"]);
      expect(fs.existsSync(hookMarker)).toBe(true);

      // The owner's own SessionStart hook is listed in the banner, and the launch went on.
      expect(first.stderr).toContain("also active from your claude config: hooks: 'SessionStart #1 (command)'");

      // A line appended to alpha's SKILL.md: no prompt, and the artifact holds it.
      fs.appendFileSync(path.join(libraryDir(), "skills", "alpha", "SKILL.md"), "a new line\n");
      const edited = await run([]);
      expect(edited.code, edited.stderr).toBe(0);
      expect(edited.prompts).toEqual([]);
      const call = lines(logFile).at(-1)!;
      const pluginDir = call.argv[call.argv.indexOf("--plugin-dir") + 1] as string;
      expect(fs.readFileSync(path.join(pluginDir, "skills", "alpha", "SKILL.md"), "utf8")).toContain("a new line\n");

      // A fifth server: one prompt, for it only; five start.
      const text = fs.readFileSync(suitYaml, "utf8");
      fs.writeFileSync(suitYaml, text.replace("mcp:\n", `mcp:\n  fifth: {command: '${FIXTURE_SERVER_MJS}', args: [fifth]}\n`));
      const added = await run([true]);
      expect(added.code, added.stderr).toBe(0);
      expect(added.prompts).toEqual(["Approve mcp:fifth?"]);
      expect(added.started).toEqual(["fetch", "fifth", "fs", "local", "own"]);

      // A newer claude launches, with the checked-on note.
      const prevVersion = process.env.FAKE_CLAUDE_VERSION;
      process.env.FAKE_CLAUDE_VERSION = "2.1.340";
      onTestFinished(() => {
        if (prevVersion === undefined) delete process.env.FAKE_CLAUDE_VERSION;
        else process.env.FAKE_CLAUDE_VERSION = prevVersion;
      });
      const newer = await run([]);
      expect(newer.code, newer.stderr).toBe(0);
      expect(newer.stderr).toContain("checked on 2.1.336, running 2.1.340");
      expect(newer.started).toEqual(["fetch", "fifth", "fs", "local", "own"]);
      expect(lines(logFile)).toHaveLength(4);
    },
    T,
  );
});
