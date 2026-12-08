import { spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, onTestFinished } from "vitest";
import type { DepRecord } from "../../src/core/deps/detect.js";
import { defaultResolver, setDefaultResolver, type IntegrityResolver } from "../../src/core/deps/resolve.js";
import { depsDir, libraryDir, strongsuitHome, suitsDir } from "../../src/core/home.js";
import { recordLocalOrigin } from "../../src/core/lock.js";
import { makeWritableRecursive, publishDir } from "../../src/core/publish.js";
import { treeHash, walkTree } from "../../src/core/tree.js";
import { parseManifestV2 } from "../../src/core/manifest/parse.js";
import { parsePermissions, type Permissions } from "../../src/core/manifest/permissions.js";
import type { HookV2, ManifestV2, McpServerV2 } from "../../src/core/manifest/types.js";
import { reviewSuit, type ReviewOutcome, type ReviewSuitOptions } from "../../src/core/review/review-suit.js";
import { buildSuit, makeCompileInput, type BuiltSuit, type CompileInput } from "../../src/core/build.js";
import { prepare, type PrepareInput, type PrepareResult } from "../../src/core/prepare.js";
import type { Adapter } from "../../src/core/adapter.js";
import { digestOf, sha256Hex } from "../../src/core/hash.js";
import { compile, type CompileResult } from "../../src/core/compile.js";
import { fakeCaps } from "./fixtures/fake-adapter.js";
import { FIXTURE_SERVER_MJS } from "./fixtures/fake-claude.js";
import { parseLayerSpec, resolveLayers, type LayerLoader } from "../../src/core/layers.js";
import { loadSnapshot, type Snapshot } from "../../src/core/snapshot.js";

export { makeWritableRecursive };
export { fakeCaps, makeFakeAdapter, type DeepPartial, type FakeAdapter, type FakeAdapterOptions } from "./fixtures/fake-adapter.js";
export { claudeRunnable, fakeClaude, FAKE_CLAUDE_MJS, FIXTURE_SERVER_MJS, syntheticClaudeHome, withFakeClaudeOnPath } from "./fixtures/fake-claude.js";

/**
 * Points STRONGSUIT_HOME at a fresh temp dir and STRONGSUIT_CACHE at
 * `<temp>/cache`. `restore()` puts back both previous values (test/setup.ts
 * always sets a home, so it is never deleted unless it was unset before) and
 * removes the dir.
 */
export function enterTempHome(): { dir: string; restore(): void } {
  const had = Object.prototype.hasOwnProperty.call(process.env, "STRONGSUIT_HOME");
  const prev = process.env.STRONGSUIT_HOME;
  const hadCache = Object.prototype.hasOwnProperty.call(process.env, "STRONGSUIT_CACHE");
  const prevCache = process.env.STRONGSUIT_CACHE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-core-"));
  process.env.STRONGSUIT_HOME = dir;
  process.env.STRONGSUIT_CACHE = path.join(dir, "cache");
  return {
    dir,
    restore() {
      if (had) process.env.STRONGSUIT_HOME = prev;
      else delete process.env.STRONGSUIT_HOME;
      if (hadCache) process.env.STRONGSUIT_CACHE = prevCache;
      else delete process.env.STRONGSUIT_CACHE;
      makeWritableRecursive(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A fresh STRONGSUIT_HOME per test; returns an accessor for its path. */
export function useTempHome(): () => string {
  let current: { dir: string; restore(): void } | undefined;
  beforeEach(() => {
    current = enterTempHome();
  });
  afterEach(() => {
    current?.restore();
    current = undefined;
  });
  return () => {
    if (!current) throw new Error("useTempHome: no temp home outside a test");
    return current.dir;
  };
}

/** A fresh dir outside the strongsuit home (real path, native form), removed when the test ends. */
export function outsideDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "strongsuit-out-")));
  onTestFinished(() => {
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Writes `suits/<name>/suit.yaml` under the current home; returns its path. */
export function writeSuit(name: string, yaml: string): string {
  const file = path.join(suitsDir(), name, "suit.yaml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, yaml);
  return file;
}

/** Writes `library/<kind>/<name>/<rel>` for each file; returns the component root. */
export function writeLibraryFile(kind: string, name: string, files: Record<string, string>): string {
  const root = path.join(libraryDir(), kind, name);
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return root;
}

/**
 * An unreviewed local suit `name` (as `suit new` leaves it): skill `a` and
 * server `one`. Its first review is one pending batch, `Approve mcp:one?`
 * (shared by the `suit run`/`suit review` and CLI hygiene tests).
 */
export function pendingBatchSuit(name = "s"): void {
  writeLibraryFile("skills", "a", { "SKILL.md": "first" });
  writeSuit(name, `version: 2\nname: ${name}\nskills: [a]\nmcp:\n  one: {command: '${FIXTURE_SERVER_MJS}', args: [one]}\n`);
  recordLocalOrigin(name, "suit new");
}

/** A parsed minimal v2 manifest named `name`, with `fields` laid over it. */
export function v2(name: string, fields: Partial<ManifestV2> = {}): ManifestV2 {
  return { ...parseManifestV2({ version: 2, name }, "mem"), ...fields };
}

/** A normalized stdio MCP server entry. */
export function stdio(command: string, args: string[] = [], env: Record<string, string> = {}): McpServerV2 {
  return { transport: "stdio", command, args, env };
}

/** A normalized portable hook: event `stop`, required, with `extra` laid over it. */
export function hook(command: string, extra: Partial<HookV2> = {}): HookV2 {
  return { event: "stop", command, optional: false, ...extra };
}

/** Parsed portable permissions: `parsePermissions(doc, "f")`. */
export function perms(doc: unknown): Permissions {
  return parsePermissions(doc, "f");
}

const FAKE_HOSTS: Record<string, string> = { node: "/usr/bin/node", jq: "/usr/bin/jq" };
const FAKE_PUBLISHED = "2020-01-01T00:00:00.000Z";
const FAKE_NPM_INTEGRITY = `sha512-${"A".repeat(86)}==`;
const FAKE_PYPI_HASH = `sha256:${"0".repeat(64)}`;

/** Every path `fakeHost` has handed out: check mode looks these up again by path (Task 24's launch-path re-check). */
const fakeHostPaths = new Set<string>();

/** C9: a bare command resolves to /usr/bin/<name>, found there and approved there. */
function fakeHost(dep: DepRecord): DepRecord {
  const at = FAKE_HOSTS[dep.spec] ?? `/usr/bin/${dep.spec}`;
  fakeHostPaths.add(at);
  return { ...dep, launchPath: at, resolvedPath: at };
}

/** A real one-file copy (`bin.js`) in depsDir() with a correct tree hash. */
function fakeCopy(dep: DepRecord): DepRecord {
  fs.mkdirSync(depsDir(), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(depsDir(), ".tmp-"));
  fs.writeFileSync(path.join(tmp, "bin.js"), `// ${dep.kind} ${dep.spec}\n`);
  const hash = treeHash(walkTree(tmp, { recordExternalLinks: true }));
  const id = hash.slice(0, 32);
  publishDir(tmp, path.join(depsDir(), id), (d) => treeHash(walkTree(d, { recordExternalLinks: true })) === hash);
  const integrity = dep.kind === "npm" ? FAKE_NPM_INTEGRITY : FAKE_PYPI_HASH;
  return {
    ...dep,
    artifact: { id, treeHash: hash, entry: "bin.js" },
    closure: [{ name: dep.name!, version: dep.version!, integrity, publishedAt: FAKE_PUBLISHED }],
  };
}

/**
 * An IntegrityResolver without network or PATH lookups: bare host commands
 * from a fixed map (any other is `/usr/bin/<name>`), packages get a one-file
 * copy at prefetch, a path it handed out is found again in check mode, and
 * everything else (other explicit program paths, check-mode
 * packages, oci) is the real resolver's.
 */
export const fakeResolver: IntegrityResolver = {
  async resolve(deps, opts) {
    const real = defaultResolver({
      run: () => {
        throw new Error("fakeResolver runs nothing");
      },
      fetch: async () => {
        throw new Error("fakeResolver fetches nothing");
      },
      pathEnv: "",
    });
    const out: DepRecord[] = [];
    for (const dep of deps) {
      // A floating package is pinned to 0.0.0-test at prefetch.
      if (dep.status === "floating" && (dep.kind === "npm" || dep.kind === "pypi") && opts.mode === "prefetch") {
        out.push(fakeCopy({ ...dep, status: "pinned", version: "0.0.0-test" }));
      } else if (dep.status !== "pinned" && dep.status !== "floating") out.push(dep);
      // C9: an explicit path goes to the real lookup (on disk: "not found", in a suit tree, inside the home).
      else if (dep.kind === "host" && !/[\\/]/.test(dep.spec)) out.push(fakeHost(dep));
      // A path the fake handed out, looked up again in check mode: still there, unchanged.
      else if (dep.kind === "host" && opts.mode === "check" && fakeHostPaths.has(dep.spec)) out.push({ ...dep, launchPath: dep.spec, resolvedPath: dep.spec });
      else if ((dep.kind === "npm" || dep.kind === "pypi") && opts.mode === "prefetch") out.push(fakeCopy(dep));
      else out.push(...(await real.resolve([dep], opts)));
    }
    return out;
  },
};

/**
 * A reviewed local suit: writes each skill (`SKILL.md` = its text) and
 * `suits/<name>/suit.yaml` (`version: 2`, `name`, then `yamlBody`), records
 * local origin, and runs `reviewSuit`. The default approves everything (C8);
 * tests that need refusals call `reviewSuit` themselves.
 */
export async function reviewedLocal(
  name: string,
  yamlBody: string,
  skills: Record<string, string>,
  opts: ReviewSuitOptions = {},
): Promise<{ roots: Record<string, string>; outcome: ReviewOutcome }> {
  const roots: Record<string, string> = {};
  for (const [skill, text] of Object.entries(skills)) roots[skill] = writeLibraryFile("skills", skill, { "SKILL.md": text });
  writeSuit(name, `version: 2\nname: ${name}\n${yamlBody}`);
  recordLocalOrigin(name, "suit new");
  const outcome = await reviewSuit(name, {
    interactive: true,
    confirm: async () => true,
    confirmBatch: async () => true,
    print: () => {},
    resolver: fakeResolver,
    ...opts,
  });
  return { roots, outcome };
}

/** One layer for `reviewedLayers`/`builtFrom`: the suit body after `version`/`name`, and its skills. */
export interface LayerFixture {
  yaml: string;
  skills: Record<string, string>;
}

/** Reviews each layer as a local suit (`reviewedLocal`, in order) and loads its snapshot. */
export async function reviewedLayers(layers: Record<string, LayerFixture>): Promise<Record<string, Snapshot>> {
  const out: Record<string, Snapshot> = {};
  for (const [name, l] of Object.entries(layers)) {
    const { outcome } = await reviewedLocal(name, l.yaml, l.skills);
    out[name] = loadSnapshot(outcome.snapshot);
  }
  return out;
}

/** A LayerLoader over reviewed snapshots: each layer's approved manifest and hook ids. */
export function snapshotLoader(snaps: Record<string, Snapshot>): LayerLoader {
  return (name) => {
    if (!Object.hasOwn(snaps, name)) throw new Error(`no reviewed snapshot for layer '${name}'`);
    const body = snaps[name].body;
    return { manifest: body.manifest, hookIds: body.hookIds, xHookIds: body.xHookIds };
  };
}

/** `reviewedLocal` per layer, then `resolveLayers(spec)` and `buildSuit` (`strict` goes to both). */
export async function builtFrom(layers: Record<string, LayerFixture>, spec: string, opts: { strict?: boolean } = {}): Promise<BuiltSuit> {
  const snaps = await reviewedLayers(layers);
  const resolved = resolveLayers(parseLayerSpec(spec), snapshotLoader(snaps), opts);
  return buildSuit(resolved, snaps, opts);
}

/**
 * A `builtFrom` suit (layer `p`) whose manifest has only this `permissions`
 * block. A scalar axis value sets all four scopes, as in the manifest.
 */
export async function builtWithPermissions(permissions: Record<string, unknown>): Promise<BuiltSuit> {
  // JSON is valid YAML flow syntax, so the block is written as given.
  return builtFrom({ p: { yaml: `permissions: ${JSON.stringify(permissions)}\n`, skills: {} } }, "p");
}

/**
 * A CompileInput for `suit`, with `over` laid over the defaults: harness and
 * binary `claude`, versions `1`, entry `interactive`, nothing skipped, an
 * empty ambient inventory, `fakeCaps()`.
 */
export function inputOf(suit: BuiltSuit, over: Partial<Omit<CompileInput, "hash" | "launch">> = {}): CompileInput {
  return makeCompileInput({
    suit,
    harness: "claude",
    harnessBinary: "claude",
    harnessVersion: "1",
    adapterVersion: "1",
    entryPoint: "interactive",
    skipped: [],
    ambient: { items: [], hash: digestOf([]) },
    caps: fakeCaps(),
    validator: "native",
    ...over,
  });
}

/** `builtFrom(layers, spec)`, then `inputOf`. */
export async function inputFor(
  layers: Record<string, LayerFixture>,
  spec: string,
  over: Partial<Omit<CompileInput, "hash" | "launch">> = {},
): Promise<CompileInput> {
  return inputOf(await builtFrom(layers, spec), over);
}

/**
 * Reviews `layers` (`reviewedLayers`), then runs the public `prepare()` on
 * `spec` with a fresh temp cwd, no args, not resuming, no flags and
 * `fakeResolver`, `over` laid over that.
 */
export async function preparedWith(adapter: Adapter, layers: Record<string, LayerFixture>, spec: string, over: Partial<PrepareInput> = {}): Promise<PrepareResult> {
  await reviewedLayers(layers);
  return prepare({ spec, adapter, cwd: outsideDir(), args: [], resume: false, flags: {}, resolver: fakeResolver, ...over });
}

/**
 * `compile(input, adapter)`; with `cache`, under `STRONGSUIT_CACHE=<cache>`
 * for this call only (an independent build in another cache).
 */
export function compiledFor(adapter: Adapter, input: CompileInput, over: { cache?: string } = {}): CompileResult {
  if (over.cache === undefined) return compile(input, adapter);
  const prev = process.env.STRONGSUIT_CACHE;
  process.env.STRONGSUIT_CACHE = over.cache;
  try {
    return compile(input, adapter);
  } finally {
    if (prev === undefined) delete process.env.STRONGSUIT_CACHE;
    else process.env.STRONGSUIT_CACHE = prev;
  }
}

/**
 * Every file and link under `dir` (a compiled artifact dir,
 * `<cache>/artifacts/<key>/artifact`), keyed by POSIX path: a link's target,
 * or a file's mode and the sha256 of its bytes after the entry dir becomes
 * `<CACHE>/artifacts/<KEY>`, the cache root `<CACHE>` and the strongsuit home
 * `<HOME>` (longest first). The key is the input hash, which holds the temp
 * home, so it is normalized too. Directories aren't listed.
 */
export function treeOf(dir: string): Record<string, { mode: number; sha256: string } | { link: string }> {
  const entry = path.dirname(dir);
  const cache = path.dirname(path.dirname(entry));
  const home = strongsuitHome();
  const swaps: [string, string][] = [];
  for (const [from, to] of [
    [entry, "<CACHE>/artifacts/<KEY>"],
    [cache, "<CACHE>"],
    [home, "<HOME>"],
  ] as const) {
    swaps.push([from, to]);
    try {
      const real = fs.realpathSync(from);
      if (real !== from) swaps.push([real, to]);
    } catch {
      // Not there: only the given spelling.
    }
  }
  // Also each path as it is spelled inside a JSON string (Windows backslashes doubled).
  for (const [from, to] of [...swaps]) {
    const escaped = JSON.stringify(from).slice(1, -1);
    if (escaped !== from) swaps.push([escaped, to]);
  }
  swaps.sort((a, b) => b[0].length - a[0].length);
  const out: Record<string, { mode: number; sha256: string } | { link: string }> = {};
  const visit = (abs: string, rel: string): void => {
    for (const name of fs.readdirSync(abs).sort()) {
      const p = path.join(abs, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = fs.lstatSync(p);
      // Link targets with `/` whatever the platform's separator (Windows writes `..\..\x`).
      if (st.isSymbolicLink()) out[r] = { link: fs.readlinkSync(p).split(path.sep).join("/") };
      else if (st.isDirectory()) visit(p, r);
      else {
        let text = fs.readFileSync(p).toString("latin1");
        for (const [from, to] of swaps) text = text.split(from).join(to);
        out[r] = { mode: st.mode & 0o777, sha256: sha256Hex(Buffer.from(text, "latin1")) };
      }
    }
  };
  visit(dir, "");
  return out;
}

/** `spawn` with a hard timeout (30 s): a hung child is killed with SIGKILL, never left behind. */
export const timedSpawn = ((cmd: string, args: readonly string[], opts: SpawnOptions) =>
  spawn(cmd, args, { ...opts, timeout: 30_000, killSignal: "SIGKILL" })) as unknown as typeof spawn;

const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * Runs the CLI in-process (`main(argv)`): the prompter answers from
 * `answers` in order (an unexpected prompt throws) and reports `isTTY()` as
 * `tty`; the default resolver is `resolver` (`fakeResolver` by default);
 * claude spawns through `spawn` (`timedSpawn` by default). stdout and stderr,
 * and `console.log`/`console.error`, are captured (colors stripped); every
 * seam is restored afterwards.
 */
export async function runCli(
  argv: string[],
  o: { tty?: boolean; answers?: boolean[]; resolver?: IntegrityResolver; spawn?: typeof spawn } = {},
): Promise<{ code: number; stdout: string; stderr: string; prompts: string[] }> {
  const { main } = await import("../../src/cli.js");
  const { setPrompter } = await import("../../src/commands/core/prompt.js");
  const { setLaunchSpawn } = await import("../../src/commands/core/run.js");
  const prompts: string[] = [];
  const answers = [...(o.answers ?? [])];
  setPrompter({
    isTTY: () => o.tty === true,
    confirm: async (message) => {
      prompts.push(message);
      const a = answers.shift();
      if (a === undefined) throw new Error(`unexpected prompt: ${message}`);
      return a;
    },
  });
  setDefaultResolver(o.resolver ?? fakeResolver);
  setLaunchSpawn(o.spawn ?? timedSpawn);
  let stdout = "";
  let stderr = "";
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  // The legacy commands print through console (which vitest intercepts before process.stdout).
  const realLog = console.log;
  const realError = console.error;
  console.log = (...a: unknown[]) => {
    stdout += `${a.map(String).join(" ")}\n`;
  };
  console.error = (...a: unknown[]) => {
    stderr += `${a.map(String).join(" ")}\n`;
  };
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await main(argv);
    return { code, stdout: stdout.replace(ANSI, ""), stderr: stderr.replace(ANSI, ""), prompts };
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    console.log = realLog;
    console.error = realError;
    setPrompter(null);
    setDefaultResolver(null);
    setLaunchSpawn(null);
  }
}
