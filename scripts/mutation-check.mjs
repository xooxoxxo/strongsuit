#!/usr/bin/env node
/**
 * Safety mutation check (plan Task 25).
 *
 * For each mutation below: add a detached git worktree of HEAD under
 * `<base>/mut-<n>-<random>`, where `<base>` is `$STRONGSUIT_MUT_DIR` or
 * `<os tmpdir>/strongsuit-mut`, link the main checkout's node_modules into
 * it, apply one exact string replacement, and run the named vitest file with
 * the JSON reporter. A mutation is "killed" only when the named test itself
 * fails. Every worktree this script created is removed at the end with
 * `git worktree remove --force` (only those; nothing is pruned).
 *
 * vitest may write its cache under the linked node_modules; that is the
 * main checkout's own cache dir, never a source file.
 *
 * Results:
 * - killed: the named test failed.
 * - survived: the named test passed with the mutation applied.
 * - anchor not found: `find` doesn't occur exactly once; nothing was run.
 * - error: the file didn't load, the named test wasn't in the report, or
 *   the run produced no report.
 *
 * Before the mutations, one unmutated worktree runs every named test file
 * and requires every named test to pass, so a test that already fails can't
 * count as a kill.
 *
 * Prints a Markdown table and `N/<rows> killed`; exits non-zero unless all are killed.
 *
 * Usage: node scripts/mutation-check.mjs [--only 3,7]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MUTATIONS = [
  {
    file: "src/core/review/decide.ts",
    what: "let `yes` approve red",
    find: 'if (opts.yes === true && item.risk !== "red") return "yes";',
    replace: 'if (opts.yes === true) return "yes";',
    testFile: "test/core/decide.test.ts",
    test: "yes never approves red…",
  },
  {
    file: "src/core/review/decide.ts",
    what: "let `yes` approve changed (remote)",
    find: 'if (state !== "new" || p.refusedBefore === true) return undefined;',
    replace: "if (p.refusedBefore === true) return undefined;",
    testFile: "test/core/decide.test.ts",
    test: "yes never approves red or changed…",
  },
  {
    file: "src/core/review/decide.ts",
    what: "a changed MCP item in a local suit approved as `local-origin`",
    find: 'if (item.type === "file") return "local-origin";',
    replace: 'if (item.type === "file" || item.type === "mcp") return "local-origin";',
    testFile: "test/core/decide.test.ts",
    test: "a changed MCP item in a local suit goes into the batch",
  },
  {
    file: "src/core/manifest/permissions.ts",
    what: "`narrowsOrEqual` ignoring removed `tool_deny` names",
    find: "return (prev.tool_deny ?? []).every((t) => denied.has(t));",
    replace: "return true;",
    testFile: "test/core/decide.test.ts",
    test: '{"tool_deny":["A","B"]} → {"tool_deny":["A"]} is a widening…',
  },
  {
    file: "src/core/review/decide.ts",
    what: "explicit allow from {} approved restrict-only",
    find: "return narrowsOrEqual(p.previousPermissions, next) && !newlyGrants(p.previousPermissions, next);",
    replace: "return narrowsOrEqual(p.previousPermissions, next);",
    testFile: "test/core/decide.test.ts",
    test: '{} → {"shell":"allow"} is a widening…',
  },
  {
    file: "src/core/lock.ts",
    what: "return an empty `ok` lock on a parse error",
    find: "return { state: \"unreadable\", error: `not valid JSON: ${(err as Error).message}` };",
    replace: 'return { state: "ok", lock: { version: 2, suits: {} } };',
    testFile: "test/core/lock.test.ts",
    test: "missing vs unreadable…",
  },
  {
    file: "src/core/lock.ts",
    what: "skip the revision check",
    find: "if (actual !== expectedRevision) throw new LockConflictError(suit, expectedRevision, actual);",
    replace: "if (false) throw new LockConflictError(suit, expectedRevision, actual);",
    testFile: "test/core/lock.test.ts",
    test: "compare-and-set…",
  },
  {
    file: "src/core/suits.ts",
    what: 'skip the "fails to parse" guard',
    find: '      } catch (err) {\n        throw new ManifestError(\n          file,\n          "",\n          `refusing to overwrite',
    replace: '      } catch (err) {\n        existing = { readOnly: false } as SuitDoc;\n        if (false) throw new ManifestError(\n          file,\n          "",\n          `refusing to overwrite',
    testFile: "test/core/suits.test.ts",
    test: "never overwrites…",
  },
  {
    file: "src/core/manifest/permissions.ts",
    what: "always take `next`",
    find: "else if (!ctx.allowWidening && isWider(axis, av, bv)) {",
    replace: "else if (false) {",
    testFile: "test/core/permissions.test.ts",
    test: "a deny survives…",
  },
  {
    file: "src/core/snapshot.ts",
    what: "skip the digest check",
    find: 'if (contents.digest !== ref.digest) throw new SnapshotTamperError(ref, ".", "content digest doesn\'t match");',
    replace: 'if (false) throw new SnapshotTamperError(ref, ".", "content digest doesn\'t match");',
    testFile: "test/core/snapshot.test.ts",
    test: "detects edit tampering",
  },
  {
    file: "src/core/tree.ts",
    what: "allow escaping links",
    find: "throw new TreeError(rel, `link target '${target}' escapes the component`);",
    replace: "return null;",
    testFile: "test/core/tree-library.test.ts",
    test: "refuses an escaping link…",
  },
  {
    file: "src/core/snapshot.ts",
    what: "publish copies the trees from the live library root, not the staged copy",
    find: "fs.renameSync(t.root, path.join(kindDir, path.basename(t.root)));",
    replace:
      'fs.cpSync(path.join(path.dirname(snapshotsDir()), "library", t.kind, path.basename(t.root)), path.join(kindDir, path.basename(t.root)), { recursive: true });',
    testFile: "test/core/review-suit.test.ts",
    test: "an edit made during the confirmation prompt…",
  },
  {
    file: "src/core/review/review-suit.ts",
    what: "drop rejected settings silently",
    find: '(d) => !d.approved && (d.item.restriction || d.item.type === "manifest")',
    replace: '(d) => !d.approved && ((d.item.restriction && d.item.type !== "settings") || d.item.type === "manifest")',
    testFile: "test/core/review-suit.test.ts",
    test: "two native hooks… settings rejection refuses",
  },
  {
    file: "src/core/review/review-suit.ts",
    what: "a content-only review decides every pending item",
    find: "const deciding = contentOnly ? pending.filter((p) => isContent(p, origin.kind)) : pending;",
    replace: "const deciding = pending;",
    testFile: "test/core/review-suit.test.ts",
    test: "contentOnly takes a skill edit and keeps the old definition of a changed server",
  },
  {
    file: "src/core/build.ts",
    what: "leave the probe's `caps` out of the cache key",
    find: "return digestOf({ ...input, suit: { ...suitRest, trees: rootless } });",
    replace: "const { caps: _caps, ...noCaps } = input;\n  return digestOf({ ...noCaps, suit: { ...suitRest, trees: rootless } });",
    testFile: "test/core/compile.test.ts",
    test: "a probe that found other flags or hiding mechanisms gives a different key…",
  },
  {
    file: "src/core/prepare.ts",
    what: "compile before `classifySupport`",
    find: "  const support = classifySupport(assessment, launching,",
    replace:
      "  compile(makeCompileInput({ suit, harness: adapter.harness, harnessBinary: probe.binary, harnessVersion: probe.version, adapterVersion: adapter.adapterVersion, entryPoint, skipped: [...assessment.skipped], ambient, caps }), adapter);\n  const support = classifySupport(assessment, launching,",
    testFile: "test/core/prepare.test.ts",
    test: "blocks before compiling…",
  },
  {
    file: "src/core/layers.ts",
    what: "let a later `inherit`/`auto_swap` win without the widening check",
    find: "if (index > 0 && next === wide && cur !== wide && !allowWidening) {",
    replace: "if (false) {",
    testFile: "test/core/layers.test.ts",
    test: "a later inherit: ambient or auto_swap: allow is a widening (Q5)",
  },
  {
    file: "src/core/compile.ts",
    what: "reuse an existing entry without comparing it to the rebuild",
    find: "if (lexists(entry) && !sameEntry(entry, digest, result)) moveAside(entry);\n      const published = publishDir(tmp, entry, (dest) => sameEntry(dest, digest, result));",
    replace: "const published = publishDir(tmp, entry, () => true);",
    testFile: "test/core/compile.test.ts",
    test: "an entry changed together with its result.json and the index…",
  },
  {
    file: "src/core/deps/prefetch.ts",
    what: "skip the closure age check (npm)",
    find: "const young = ageGate(closure, ctx);\n      const entry = npmEntry(tmp, { ...dep, version });",
    replace: "const young = false;\n      const entry = npmEntry(tmp, { ...dep, version });",
    testFile: "test/core/deps-resolve.test.ts",
    test: "a young transitive dependency refuses…",
  },
  {
    file: "src/core/deps/resolve.ts",
    what: "`verifyDepArtifact` returns ok without rehashing",
    find: "const state = checkCopy(path.join(depsDir(), a.id), a.treeHash);",
    replace: 'const state = fs.existsSync(path.join(depsDir(), a.id)) ? "ok" : "missing";',
    testFile: "test/core/deps-resolve.test.ts",
    test: "verifyDepArtifact catches a changed and a missing copy",
  },
  {
    file: "src/core/deps/prefetch.ts",
    what: "a floating install without `--before`",
    find: "if (limit !== undefined) args.push(`--before=${limit.toISOString()}`);",
    replace: "if (limit !== undefined && dep.version !== undefined) args.push(`--before=${limit.toISOString()}`);",
    testFile: "test/core/deps-resolve.test.ts",
    test: "a floating npm package is pinned to the newest release at least 5 days old…",
  },
  {
    file: "src/core/deps/resolve.ts",
    what: "a repair that ignores a changed closure",
    find: "if (change === undefined && fresh.slice(0, n).every((r, i) => r.version === prev[i].version)) {",
    replace: "if (fresh.slice(0, n).every((r, i) => r.version === prev[i].version)) {",
    testFile: "test/core/review-suit.test.ts",
    test: "npm repair at the same top-level version with a new transitive needs review…",
  },
  {
    file: "src/core/prepare.ts",
    what: "skip the dependency copy check",
    find: "if (d.artifact !== undefined && !verifyDepArtifact(d).ok) return DEP_COPY_REASON;",
    replace: "if (false) return DEP_COPY_REASON;",
    testFile: "test/core/prepare.test.ts",
    test: "a changed dependency copy turns only its server off…",
  },
  {
    file: "src/core/build.ts",
    what: "build ignores native refusals",
    find: "  if (lines.length > 0) throw new NativeHookBlockedError(lines);",
    replace: "  if (false) throw new NativeHookBlockedError(lines);",
    testFile: "test/core/native-hooks.test.ts",
    test: "build blocks a native hook the merged suit can't honour…",
  },
  {
    file: "src/core/adapters/claude/settings.ts",
    what: "settings drops a portable hook with no launch entry",
    find: "if (!Object.hasOwn(input.launch, key)) throw new Error(`claude compile: ${key} has no launch entry`);",
    replace: "if (!Object.hasOwn(input.launch, key)) return;",
    testFile: "test/core/adapters/claude-compile.test.ts",
    test: "a hook that should run but has no launch entry refuses to compile…",
  },
  {
    file: "src/core/adapters/claude/settings.ts",
    what: "settings drops a native command hook with no launch entry",
    find: "if (!Object.hasOwn(input.launch, owner)) throw new Error(`claude compile: ${owner} has no launch entry`);",
    replace: "if (!Object.hasOwn(input.launch, owner)) return;",
    testFile: "test/core/adapters/claude-compile.test.ts",
    test: "a hook that should run but has no launch entry refuses to compile…",
  },
  {
    file: "src/core/adapters/claude/args.ts",
    what: "short-alias cluster walk skipped",
    find: '    if (a.length > 1 && a.startsWith("-")) {',
    replace: "    if (false) {",
    testFile: "test/core/adapters/claude-session.test.ts",
    test: "a short alias with an attached value is read as commander reads it…",
  },
  {
    file: "src/core/launch/run.ts",
    what: "the secret file is left after exit",
    find: "    if (secretPath !== undefined) fs.rmSync(secretPath, { force: true });",
    replace: "",
    testFile: "test/core/launch.test.ts",
    test: "a secret reaches only its server, through a 0600 file that is gone afterwards…",
  },
  {
    file: "src/core/copy.ts",
    what: "import follows a link outside the source",
    find: "      if (!within(root, real)) throw",
    replace: "      if (false) throw",
    testFile: "test/commands/core-suits.test.ts",
    test: "refuses a link to a private folder outside the source (R44)",
  },
  {
    file: "src/core/review/review-suit.ts",
    what: "answers taken without comparing the plan's fingerprint",
    find: "if (answer.fingerprint !== plan.fingerprint) throw new PlanChangedError();",
    replace: "",
    testFile: "test/core/review-answer.test.ts",
    test: "a stale fingerprint changes nothing",
  },
  {
    file: "src/commands/core/review.ts",
    what: "a suit session may answer its own review",
    find: "if (process.env.STRONGSUIT_SESSION_ID !== undefined) {",
    replace: "if (false) {",
    testFile: "test/core/review-answer.test.ts",
    test: "refused inside a suit session",
  },
  {
    file: "src/core/review/review-suit.ts",
    what: "a yes accepted for an item whose values were hidden",
    find: "if (unshown.length > 0) {",
    replace: "if (false) {",
    testFile: "test/core/review-answer.test.ts",
    test: "a new server with an env value can only be refused",
  },
];

const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const worktreeBase = process.env.STRONGSUIT_MUT_DIR || path.join(os.tmpdir(), "strongsuit-mut");
const nodeModules = path.join(repo, "node_modules");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mutation-check-"));
const created = [];

/**
 * True when a test title matches the table's name: the text before the
 * first `…` is a prefix, and any later pieces follow in order.
 */
function matches(title, name) {
  const [first, ...rest] = name.split("…").map((s) => s.trim());
  if (!title.startsWith(first)) return false;
  let at = first.length;
  for (const piece of rest) {
    if (piece === "") continue;
    const i = title.indexOf(piece, at);
    if (i === -1) return false;
    at = i + piece.length;
  }
  return true;
}

function git(args, cwd = repo) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function addWorktree(label) {
  fs.mkdirSync(worktreeBase, { recursive: true });
  const dir = path.join(worktreeBase, `mut-${label}-${randomBytes(4).toString("hex")}`);
  git(["worktree", "add", "--detach", dir, "HEAD"]);
  created.push(dir);
  fs.symlinkSync(nodeModules, path.join(dir, "node_modules"));
  return dir;
}

function removeWorktree(dir) {
  try {
    git(["worktree", "remove", "--force", dir]);
  } catch (err) {
    process.stderr.write(`warning: could not remove worktree ${dir}: ${err.message}\n`);
  }
  const i = created.indexOf(dir);
  if (i !== -1) created.splice(i, 1);
}

/** Runs one vitest file in `dir`; returns its file-level result, or an error string. */
function runVitest(dir, testFile) {
  const out = path.join(scratch, `${randomBytes(6).toString("hex")}.json`);
  const res = spawnSync(
    process.execPath,
    [path.join("node_modules", "vitest", "vitest.mjs"), "run", testFile, "--reporter=json", `--outputFile=${out}`],
    { cwd: dir, encoding: "utf8", env: { ...process.env, CI: "1" }, maxBuffer: 64 * 1024 * 1024 },
  );
  if (!fs.existsSync(out)) return { error: `no report (exit ${res.status}): ${(res.stderr || "").trim().split("\n").slice(-3).join(" / ")}` };
  const report = JSON.parse(fs.readFileSync(out, "utf8"));
  fs.rmSync(out, { force: true });
  const file = (report.testResults ?? []).find((r) => path.resolve(r.name) === path.resolve(dir, testFile) || r.name.endsWith(testFile));
  if (file === undefined) return { error: "test file not in the report" };
  return { file };
}

/** The named test's statuses in a file result: "failed" if any match failed. */
function namedStatus(file, name) {
  const hits = (file.assertionResults ?? []).filter((a) => matches(a.title, name) || matches(a.fullName ?? "", name));
  if (hits.length === 0) {
    const loadError = (file.message ?? "").trim().split("\n")[0];
    return { status: "error", note: loadError ? `file failed to load: ${loadError.slice(0, 120)}` : "named test not in the report" };
  }
  if (hits.some((a) => a.status === "failed")) return { status: "failed" };
  if (hits.every((a) => a.status === "passed")) return { status: "passed" };
  return { status: "error", note: `named test status: ${hits.map((a) => a.status).join(", ")}` };
}

function cleanup() {
  for (const dir of [...created]) removeWorktree(dir);
  fs.rmSync(scratch, { recursive: true, force: true });
}

function cell(s) {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function main() {
  // A name whose first piece is empty would match every test title.
  const unnamed = MUTATIONS.map((m, i) => ({ n: i + 1, m })).filter(({ m }) => m.test.split("…")[0].trim() === "");
  if (unnamed.length > 0) {
    process.stderr.write(`named test must start with text before any '…': ${unnamed.map((u) => `#${u.n}`).join(", ")}\n`);
    return 2;
  }
  const onlyArg = process.argv.indexOf("--only");
  const only = onlyArg === -1 ? null : new Set(process.argv[onlyArg + 1].split(",").map(Number));
  const rows = MUTATIONS.map((m, i) => ({ n: i + 1, ...m })).filter((m) => only === null || only.has(m.n));

  // Baseline: every named test passes without a mutation.
  const base = addWorktree("base");
  const baseFailures = [];
  try {
    for (const testFile of [...new Set(rows.map((r) => r.testFile))]) {
      const r = runVitest(base, testFile);
      for (const m of rows.filter((x) => x.testFile === testFile)) {
        const s = r.error !== undefined ? { status: "error", note: r.error } : namedStatus(r.file, m.test);
        if (s.status !== "passed") baseFailures.push(`#${m.n} ${m.test}: ${s.status}${s.note ? ` (${s.note})` : ""}`);
      }
    }
  } finally {
    removeWorktree(base);
  }
  if (baseFailures.length > 0) {
    process.stderr.write(`baseline failed; the named tests must pass without a mutation:\n  ${baseFailures.join("\n  ")}\n`);
    return 2;
  }

  const results = [];
  for (const m of rows) {
    let result;
    const dir = addWorktree(String(m.n));
    try {
      const target = path.join(dir, m.file);
      const src = fs.readFileSync(target, "utf8");
      const count = src.split(m.find).length - 1;
      if (count !== 1) {
        result = `anchor not found (${count} matches)`;
      } else {
        const mutated = src.replace(m.find, () => m.replace);
        if (mutated === src) {
          result = "anchor not found (replacement changed nothing)";
        } else {
          fs.writeFileSync(target, mutated);
          const r = runVitest(dir, m.testFile);
          const s = r.error !== undefined ? { status: "error", note: r.error } : namedStatus(r.file, m.test);
          result = s.status === "failed" ? "killed" : s.status === "passed" ? "SURVIVED" : `error: ${s.note}`;
        }
      }
    } finally {
      removeWorktree(dir);
    }
    results.push({ ...m, result });
    process.stderr.write(`#${m.n} ${result}\n`);
  }

  const lines = [
    "| # | File | Mutation | Named test | Result |",
    "|---|---|---|---|---|",
    ...results.map((r) => `| ${r.n} | \`${r.file}\` | ${cell(r.what)} | \`${path.basename(r.testFile)}\` "${cell(r.test)}" | ${cell(r.result)} |`),
  ];
  const killed = results.filter((r) => r.result === "killed").length;
  process.stdout.write(`${lines.join("\n")}\n\n${killed}/${results.length} killed\n`);
  return killed === results.length && results.length === MUTATIONS.length ? 0 : 1;
}

let code = 1;
try {
  code = main();
} finally {
  cleanup();
}
process.exit(code);
