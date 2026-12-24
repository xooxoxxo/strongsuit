/**
 * The GitHub workflows (plan Task 17): every action is pinned by a full
 * commit SHA with its tag in a comment, and the Claude and Codex checks
 * install exactly the checked version from `versions.ts`, never a fresher one.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { versionRow } from "../src/core/adapters/versions.js";

const DIR = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const WORKFLOWS = ["ci.yml", "docs.yml", "net-tests.yml", "release.yml", "claude-check.yml", "codex-check.yml", "desktop.yml"];

const text = (name: string): string => fs.readFileSync(path.join(DIR, name), "utf8");

/** Every `uses:` line of a workflow, trimmed. */
function usesLines(name: string): string[] {
  return text(name)
    .split("\n")
    .map((l) => l.trim().replace(/^- /, ""))
    .filter((l) => l.startsWith("uses:"));
}

describe("workflows", () => {
  it("the seven workflows are all there is", () => {
    expect(fs.readdirSync(DIR).filter((n) => n.endsWith(".yml") || n.endsWith(".yaml")).sort()).toEqual([...WORKFLOWS].sort());
  });

  it.each(WORKFLOWS)("%s pins every action by a full commit SHA, with its tag in a comment", (name) => {
    const uses = usesLines(name);
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l).toMatch(/^uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d[\w.-]*$/);
  });

  it.each(WORKFLOWS)("%s parses and runs no package runner", (name) => {
    expect(() => parse(text(name))).not.toThrow();
    expect(text(name)).not.toMatch(/\b(npx|bunx|pnpm dlx|yarn dlx|npm exec)\b/);
  });

  it("claude-check installs exactly the checked claude version, at least 5 days old", () => {
    const wf = text("claude-check.yml");
    const { version } = versionRow("claude");
    expect(wf).toContain(`CLAUDE_VERSION: "${version}"`);
    expect(wf).toContain('npm install --prefix "$RUNNER_TEMP/claude" --no-fund --no-audit --before="$before" "@anthropic-ai/claude-code@$CLAUDE_VERSION"');
    expect(wf).toContain(`before="$(node -e 'console.log(new Date(Date.now()-5*864e5).toISOString())')"`);
    // Too young: a notice and a pass, never another version.
    expect(wf).toContain("::notice::claude $CLAUDE_VERSION is younger than 5 days (published $published); real-Claude check skipped");
    expect(wf.match(/@anthropic-ai\/claude-code@[^\s"]*/g)).toEqual(["@anthropic-ai/claude-code@$CLAUDE_VERSION", "@anthropic-ai/claude-code@$CLAUDE_VERSION"]);
  });

  it("claude-check runs on push to main, pull requests, weekly and by hand, on macOS and Linux", () => {
    const doc = parse(text("claude-check.yml")) as { on: Record<string, unknown>; jobs: Record<string, { strategy?: { matrix?: { os?: string[] } } }> };
    expect(doc.on.push).toEqual({ branches: ["main"] });
    expect(Object.keys(doc.on).sort()).toEqual(["pull_request", "push", "schedule", "workflow_dispatch"]);
    const os = Object.values(doc.jobs).flatMap((j) => j.strategy?.matrix?.os ?? []);
    expect(os.some((o) => o.startsWith("macos"))).toBe(true);
    expect(os.some((o) => o.startsWith("ubuntu"))).toBe(true);
  });

  it("claude-check fails on a skipped or pending test", () => {
    const wf = text("claude-check.yml");
    expect(wf).toContain("node_modules/.bin/vitest run test/core/adapters/claude-real.test.ts --reporter=json --outputFile=claude-check.json");
    // The expected count is every real-Claude test in the file, counted the way the workflow does.
    expect(wf).toContain(`expected="$(grep -c 'it.skipIf(!claudeRunnable)(' test/core/adapters/claude-real.test.ts)"`);
    const realTests = fs.readFileSync(fileURLToPath(new URL("./core/adapters/claude-real.test.ts", import.meta.url)), "utf8");
    expect(realTests.split("\n").filter((l) => l.includes("it.skipIf(!claudeRunnable)(")).length).toBeGreaterThan(0);
    // Every one ran and passed: nothing pending, todo or failed, and passed equals expected.
    expect(wf).toContain(
      "const ok = expected > 0 && r.numTotalTests === expected && r.numPendingTests === 0 && r.numTodoTests === 0 && r.numFailedTests === 0 && r.numPassedTests === expected;",
    );
    expect(wf).toContain("if (!ok) {");
    expect(wf).toContain("process.exit(1);");
    expect(wf).toContain(`' "$expected"`);
  });

  it("codex-check installs exactly the checked codex version, at least 5 days old", () => {
    const wf = text("codex-check.yml");
    const { version } = versionRow("codex");
    expect(wf).toContain(`CODEX_VERSION: "${version}"`);
    expect(wf).toContain('npm install --prefix "$RUNNER_TEMP/codex" --no-fund --no-audit --before="$before" "@openai/codex@$CODEX_VERSION"');
    expect(wf).toContain(`before="$(node -e 'console.log(new Date(Date.now()-5*864e5).toISOString())')"`);
    expect(wf).toContain("::notice::codex $CODEX_VERSION is younger than 5 days (published $published); real-Codex check skipped");
    expect(wf.match(/@openai\/codex@[^\s"]*/g)).toEqual(["@openai/codex@$CODEX_VERSION", "@openai/codex@$CODEX_VERSION"]);
  });

  it("codex-check runs where claude-check does, with no secret", () => {
    const doc = parse(text("codex-check.yml")) as { on: Record<string, unknown>; permissions: unknown; jobs: Record<string, { strategy?: { matrix?: { os?: string[] } } }> };
    expect(doc.on.push).toEqual({ branches: ["main"] });
    expect(Object.keys(doc.on).sort()).toEqual(["pull_request", "push", "schedule", "workflow_dispatch"]);
    expect(doc.permissions).toEqual({ contents: "read" });
    const os = Object.values(doc.jobs).flatMap((j) => j.strategy?.matrix?.os ?? []);
    expect(os.some((o) => o.startsWith("macos"))).toBe(true);
    expect(os.some((o) => o.startsWith("ubuntu"))).toBe(true);
    expect(text("codex-check.yml")).not.toContain("secrets.");
  });

  it("codex-check turns the real tests on and fails on a skipped or pending one", () => {
    const wf = text("codex-check.yml");
    expect(wf).toContain('STRONGSUIT_CODEX_CHECK: "1"');
    expect(wf).toContain("node_modules/.bin/vitest run test/core/adapters/codex-real.test.ts --reporter=json --outputFile=codex-check.json");
    expect(wf).toContain(`expected="$(grep -c 'it.skipIf(!codexRunnable)(' test/core/adapters/codex-real.test.ts)"`);
    const realTests = fs.readFileSync(fileURLToPath(new URL("./core/adapters/codex-real.test.ts", import.meta.url)), "utf8");
    expect(realTests.split("\n").filter((l) => l.includes("it.skipIf(!codexRunnable)(")).length).toBeGreaterThan(0);
    expect(wf).toContain(
      "const ok = expected > 0 && r.numTotalTests === expected && r.numPendingTests === 0 && r.numTodoTests === 0 && r.numFailedTests === 0 && r.numPassedTests === expected;",
    );
    expect(wf).toContain("if (!ok) {");
    expect(wf).toContain("process.exit(1);");
    expect(wf).toContain(`' "$expected"`);
  });
});
