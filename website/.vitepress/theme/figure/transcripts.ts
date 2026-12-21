/**
 * Real `suit` CLI output for the site's figures. Nothing here is invented.
 *
 * Recorded by `website/scripts/capture-transcripts.sh` against a sandbox
 * (own HOME, STRONGSUIT_HOME and cache; stub `claude` and `codex`). Lines are
 * copied as the CLI printed them. Only these edits were made:
 * - whole lines dropped: the 45 `package <name>@<version> sha256:…` lines and the two
 *   dependency-host lines of the arxiv review (path of the capture machine's Python);
 *   Codex's closing "recorded no thread" line (the stub starts no thread);
 * - the sandbox's strongsuit home in a path is shown as `~/.strongsuit`;
 * - the `$ suit …` command line of each capture is added, as the figures show it typed.
 */

export interface TermLine { text: string; tone?: "cmd" | "out" | "dim" | "ok" | "warn" | "err" }
export type Risk = "RED" | "ORANGE" | "YELLOW";
export interface ReviewRow { key: string; risk: Risk; reason: string; outcome: "approved-local" | "approved" | "refused" }
export interface FlowCapture {
  capturedFrom: string;
  suit: { name: "writing"; skills: string[]; mcp: string[]; digest: string; tokens: string };
  library: { kind: "skill" | "MCP server" | "plugin" | "hook"; name: string }[];
  hidden: { skills: number; mcp: number };
  create: TermLine[]; review: TermLine[]; reviewRows: ReviewRow[];
  run: TermLine[]; runCodex: TermLine[];
}
export interface DriftCapture {
  capturedFrom: string;
  changedSkill: string; oldDigest: string; newDigest: string;
  blockedRun: TermLine[]; blockedExit: number;
  review: TermLine[]; rerun: TermLine[];
}

const cmd = (text: string): TermLine => ({ text: `$ ${text}`, tone: "cmd" });
const out = (text: string): TermLine => ({ text, tone: "out" });
const dim = (text: string): TermLine => ({ text, tone: "dim" });
const ok = (text: string): TermLine => ({ text, tone: "ok" });
const warn = (text: string): TermLine => ({ text, tone: "warn" });

const CAPTURED_FROM = "strongsuit main @ 2da7ea9, 2026-12-21, sandbox home";

const BANNER_TAIL: TermLine[] = [
  dim("hidden from your Claude config: 11 skills, 4 MCP servers"),
  dim("also active from your claude config: MCP servers: 'claude.ai connectors (not measured)'"),
];

export const flow: FlowCapture = {
  capturedFrom: CAPTURED_FROM,
  suit: { name: "writing", skills: ["docx", "paper-summarizer"], mcp: ["arxiv"], digest: "20d3a5d4", tokens: "~33 tok" },
  library: [
    { kind: "skill", name: "docx" },
    { kind: "skill", name: "paper-summarizer" },
    { kind: "skill", name: "pdf" },
    { kind: "skill", name: "xlsx" },
    { kind: "skill", name: "pptx" },
    { kind: "skill", name: "brainstorming" },
    { kind: "skill", name: "systematic-debugging" },
    { kind: "skill", name: "code-review" },
    { kind: "MCP server", name: "context7" },
    { kind: "MCP server", name: "playwright" },
    { kind: "MCP server", name: "sqlite" },
    { kind: "MCP server", name: "filesystem" },
  ],
  hidden: { skills: 11, mcp: 4 },
  create: [
    cmd("suit new writing --skills docx,paper-summarizer"),
    out("copied skill 'docx' from ~/.claude/skills into the library"),
    out("copied skill 'paper-summarizer' from ~/.claude/skills into the library"),
    ok("created suit 'writing': ~/.strongsuit/suits/writing/suit.yaml"),
    dim("review it before the first run: suit review writing"),
  ],
  review: [
    cmd("suit review writing"),
    ok("added skills:docx"),
    ok("added skills:paper-summarizer"),
    warn("ORANGE  mcp:arxiv"),
    dim("  starts a process or contacts a network service"),
    out('    server: "arxiv"'),
    out("    | {"),
    out('    |   "args": ['),
    out('    |     "arxiv-mcp-server"'),
    out("    |   ],"),
    out('    |   "command": "uvx",'),
    out('    |   "env": {},'),
    out('    |   "transport": "stdio"'),
    out("    | }"),
    out("    pypi arxiv-mcp-server 0.8.2 (newest release at least 5 days old; the manifest says 'uvx arxiv-mcp-server')"),
    out("      copy tree 25c2fe8c0e2b89f240ccc3b64ade587e12123a5ef6903a77502e87f70c2b6c6c, runs venv/bin/arxiv-mcp-server"),
    out("      install scripts not run"),
    out("Approve these 1 changes to suit 'writing'? They start processes or widen permissions."),
    out("? Approve mcp:arxiv? (y/N)"),
    out("? Approve mcp:arxiv? (y/N) y"),
    ok("✔ Approve mcp:arxiv? Yes"),
    ok("reviewed: revision 1"),
  ],
  // The review prints no risk for a skill that is only markdown. Risk and reason for those rows come
  // from src/core/review/plan.ts (`file` item, markdown only: YELLOW, "instructions the agent will follow").
  // The arxiv row is the CLI's own ORANGE line and reason.
  reviewRows: [
    { key: "skills:docx", risk: "YELLOW", reason: "instructions the agent will follow", outcome: "approved-local" },
    { key: "skills:paper-summarizer", risk: "YELLOW", reason: "instructions the agent will follow", outcome: "approved-local" },
    { key: "mcp:arxiv", risk: "ORANGE", reason: "starts a process or contacts a network service", outcome: "approved" },
  ],
  run: [
    cmd("suit run writing -- --version"),
    ok("wearing writing@20d3a5d4 · claude 2.1.336 · +2 skills +1 MCP · ~33 tok"),
    ...BANNER_TAIL,
    out("2.1.336 (Claude Code)"),
  ],
  runCodex: [
    cmd("suit run writing codex -- --version"),
    ok("wearing writing@03c8b5c3 · codex 0.173.0 · +2 skills +1 MCP · ~33 tok"),
    dim("hidden from your Codex config: ChatGPT connectors"),
    dim("Codex may show Folder access: press Enter (Open restricted); Esc opens Codex's Agent Command Center, Ctrl-C quits"),
    out("codex-cli 0.173.0"),
  ],
};

/**
 * Drift as the CLI really handles it (no run is blocked):
 * - a skill file edited after approval in a LOCAL suit is approved on its own (`updated skills:…`, run goes on);
 * - a changed MCP server definition is not: `suit run` names the waiting change, warns, and launches the
 *   reviewed snapshot (the old digest) with exit 0; `suit review` shows the diff; the next run wears the new digest.
 * So `changedSkill` holds the changed item's key (`mcp:arxiv`), and `blockedExit` is the run's real exit code (0).
 */
export const drift: DriftCapture = {
  capturedFrom: CAPTURED_FROM,
  changedSkill: "mcp:arxiv",
  oldDigest: "3dcdde70",
  newDigest: "3b9da1d2",
  blockedRun: [
    cmd("suit run writing -- --version"),
    warn("writing has 1 change waiting for your approval: run 'suit review writing'"),
    ok("wearing writing@3dcdde70 · claude 2.1.336 · +2 skills +1 MCP · ~33 tok"),
    ...BANNER_TAIL,
    warn("writing: changed since review (mcp:arxiv); using the reviewed snapshot"),
    out("2.1.336 (Claude Code)"),
  ],
  blockedExit: 0,
  review: [
    cmd("suit review writing"),
    warn("ORANGE  mcp:arxiv"),
    dim("  starts a process or contacts a network service"),
    out('      server: "arxiv"'),
    out("      | {"),
    out('      |   "args": ['),
    out('    - |     "arxiv-mcp-server"'),
    out('    + |     "arxiv-mcp-server",'),
    out('    + |     "--storage-path",'),
    out('    + |     "~/papers"'),
    out("      |   ],"),
    out('      |   "command": "uvx",'),
    out('      |   "env": {},'),
    out('      |   "transport": "stdio"'),
    out("      | }"),
    out("      pypi arxiv-mcp-server 0.8.2 (newest release at least 5 days old; the manifest says 'uvx arxiv-mcp-server')"),
    out("        copy tree 25c2fe8c0e2b89f240ccc3b64ade587e12123a5ef6903a77502e87f70c2b6c6c, runs venv/bin/arxiv-mcp-server"),
    out("        install scripts not run"),
    warn("    + note: '~/papers' is outside the suit: its content isn't pinned"),
    out("Approve these 1 changes to suit 'writing'? They start processes or widen permissions."),
    out("? Approve mcp:arxiv? (y/N)"),
    out("? Approve mcp:arxiv? (y/N) y"),
    ok("✔ Approve mcp:arxiv? Yes"),
    ok("reviewed: revision 3"),
  ],
  rerun: [
    cmd("suit run writing -- --version"),
    ok("wearing writing@3b9da1d2 · claude 2.1.336 · +2 skills +1 MCP · ~33 tok"),
    ...BANNER_TAIL,
    out("2.1.336 (Claude Code)"),
  ],
};
