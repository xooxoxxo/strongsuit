import { expect, test } from "vitest";
import { flow, drift } from "../../website/.vitepress/theme/figure/transcripts";
test("demo suit has skills and one MCP server and no hook", () => {
  expect(flow.suit.skills.length).toBeGreaterThanOrEqual(2);
  expect(flow.suit.mcp).toEqual(["arxiv"]);
  expect(flow.library.filter(c => flow.suit.skills.includes(c.name)).length).toBe(flow.suit.skills.length);
});
test("review rows: skills approved locally, MCP server asked", () => {
  for (const s of flow.suit.skills) expect(flow.reviewRows.find(r => r.key.includes(s))?.outcome).toBe("approved-local");
  expect(flow.reviewRows.find(r => r.key.includes("arxiv"))?.outcome).toBe("approved");
  expect(flow.reviewRows.some(r => r.outcome === "refused")).toBe(false);
});
test("every capture has a command line first and non-empty output", () => {
  for (const t of [flow.create, flow.review, flow.run, flow.runCodex, drift.heldRun, drift.review, drift.rerun]) {
    expect(t[0].tone).toBe("cmd"); expect(t[0].text.startsWith("$ suit ")).toBe(true); expect(t.length).toBeGreaterThan(1);
  }
});
test("drift changes the digest and the run holds the reviewed snapshot", () => {
  expect(drift.newDigest).not.toBe(drift.oldDigest);
  expect(drift.changedItem).toBe("mcp:arxiv");
  expect(drift.heldRun.some(l => l.text.includes("using the reviewed snapshot"))).toBe(true);
  expect(drift.heldRun.some(l => l.text.includes("suit review writing"))).toBe(true);
});
test("no ANSI escapes and no temp paths leak", () => {
  const all = JSON.stringify({ flow, drift });
  expect(all).not.toMatch(/\u001b\[/);
  expect(all).not.toMatch(/\/var\/folders|\/tmp\/|\/private\/|\/Users\//);
});
test("no stub-harness artefacts: no `-- --version`, no stub version output", () => {
  const lines = [flow.create, flow.review, flow.run, flow.runCodex, drift.heldRun, drift.review, drift.rerun].flat();
  for (const l of lines) {
    expect(l.text).not.toContain("-- --version");
    expect(l.text).not.toBe("2.1.336 (Claude Code)");
    expect(l.text).not.toBe("codex-cli 0.173.0");
  }
});
