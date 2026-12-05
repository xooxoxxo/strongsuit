<p align="center">
  <img src="https://raw.githubusercontent.com/xooxoxxo/strongsuit/main/assets/brand/readme-banner.png" alt="strongsuit — dress your agent for the occasion" width="800">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/strongsuit"><img src="https://img.shields.io/npm/v/strongsuit?color=e0a82e&label=npm" alt="npm version"></a>
  <a href="https://github.com/xooxoxxo/strongsuit/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/xooxoxxo/strongsuit/ci.yml?branch=main&label=ci" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-e0a82e" alt="MIT"></a>
  <a href="https://xooxoxxo.github.io/strongsuit/"><img src="https://img.shields.io/badge/docs-xooxoxxo.github.io%2Fstrongsuit-0d0c0a" alt="docs"></a>
</p>

**Agentic suits for Claude Code — dress your agent for the occasion.**

A **suit** is a named bundle of Claude Code customization: skills, commands, agents, rules, CLAUDE.md fragments, MCP servers, plugins, and hooks. `suit up coding` dresses your agent for the task — atomically, reversibly, without deleting anything. Remote suits go through a **review pipeline** where every component is shown, risk-classed, and individually approved before a byte of it touches your config. And `suit run` puts a suit on **one session only**, leaving your global setup untouched.

## Quick start

```bash
npm install -g strongsuit         # gives you the `suit` command

suit init                         # adopt existing skills into the library (backup taken first)
suit tailor coding --skills docx,pptx,xlsx
suit up coding                    # activate globally
suit run writing                  # or: wear a suit for ONE session, no global changes
```

## Why

Claude Code loads every installed skill's description into every session, and warns when that inflates token usage — but the only stock remedy is deleting skills and re-downloading them later. And as customization grows past skills into MCP servers, hooks, and plugins, "what is my agent wearing right now" stops having an answer.

strongsuit gives it one. The library holds everything you own, forever. A suit names the subset a task needs. Switching is one command, atomic, and reversible.

## How it works

Claude Code reads *directories* and does not care whether entries are real folders or symlinks:

```
~/.claude/
├── skills/                           ← Claude Code reads THIS
│   ├── docx -> ../strongsuit/library/docx
│   └── pptx -> ../strongsuit/library/pptx
└── strongsuit/                       ← managed by this CLI
    ├── library/                      ← real components live here, always
    ├── suits/<name>/suit.yaml        ← suit manifests
    ├── suit.lock                     ← content pins for reviewed components
    └── ledger.json                   ← ownership record for JSON config writes
```

File-based components (skills, commands, agents, rules) activate via symlinks into the library. JSON-based components (MCP servers, plugins, hooks) go through an **ownership ledger**: strongsuit only ever modifies keys it wrote itself, detects foreign edits by hash and refuses to clobber them, backs up every file before first touch, and journals every activation so a failure rolls the whole switch back. Foreign symlinks and unknown config keys are left alone, always.

## The review pipeline

`suit install owner/repo` fetches a remote suit into **quarantine** — nothing exists outside it until reviewed. Every component is printed in full and risk-classed:

- **prompt-surface** (skills, commands, agents, rules, CLAUDE.md) — text that steers your agent; the prompt-injection surface
- **process/network** (MCP servers, plugins) — things that run processes or talk to the network
- **code-executing** (hooks) — commands that run the moment an event fires

You approve each component individually. Approvals pin content by hash in `suit.lock`: unchanged content activates silently forever after, while content that drifts — upstream update or local tamper, indistinguishable by design — is **blocked with a diff** until a human re-approves it. `suit sync` re-fetches an installed suit and delta-reviews only what changed. Rejecting a new version never un-approves the one you already vetted.

## Per-session suits

```bash
suit run writing -- -p "draft the launch post"   # one session wears 'writing'
echo writing > .suitrc                           # this directory's default suit
suit run                                         # reads .suitrc (nearest ancestor wins)
suit resume                                      # resume, re-dressed in the suit it was born with
```

`suit run` materializes the suit as an ephemeral plugin directory of library symlinks and launches `claude` with it: skills/commands/agents for that session only, and **exactly** the suit's MCP servers via strict config replacement. Zero global mutation; the temp dir is cleaned on exit.

Two honest mechanics, printed at launch rather than papered over:

- **Skills are additive per session** — the session gets the suit *plus* the ambient global/project set. Keep the global set lean if you want sessions close to exclusive.
- **MCP does not survive a bare resume** — skills replay with the conversation prefix, but MCP flags must be re-applied every launch. strongsuit records every launched session's suit, so `suit resume` and `suit run --continue` re-dress conversations correctly. Bare `claude --resume` gets the ambient config back; no hook can prevent that.

## Before and after

<p align="center">
  <img src="https://raw.githubusercontent.com/xooxoxxo/strongsuit/main/assets/shots/suit-up.gif" alt="suit legacy-list, suit up coding, suit legacy-list: 7/7 skills and ~637 tokens become 3/7 and ~275" width="800">
</p>

Real output from a sandboxed library. `suit up coding` takes the loaded descriptions from 7/7 (~637 tokens) to 3/7 (~275). More shots in [`assets/shots/`](assets/shots/): [`suit legacy-status`](assets/shots/status.png), [`suit legacy-show`](assets/shots/show.png) (legacy output), [the review pipeline](assets/shots/install-review.png), [`suit run`](assets/shots/run.png).

Token counts are **estimates** (SKILL.md bytes / 4), useful for spotting bloated skills at a glance, not measurements. The real savings show up in your Claude Code session context.

## Safety

- **Nothing is deleted.** Components live in the library forever. Switching moves symlinks and ledgered JSON entries only.
- **Ownership is absolute.** Symlinks are only removed when their first hop resolves into the library; JSON keys are only touched when the ledger records strongsuit wrote them. Foreign edits are detected by hash and refused, not overwritten.
- **Everything is journaled.** A failed activation rolls back to the previous state; `suit off` deactivates cleanly.
- **`suit init` takes a snapshot first.** `suit restore` returns the active directory to its exact pre-init state.
- **Remote content is quarantined until approved.** Aborting a review leaves your machine byte-identical.

## Commands

Core commands (suits in `~/.strongsuit`, one session at a time):

```bash
suit new <suit> [--skills a,b]         # Create a suit; a skill only in ~/.claude/skills is copied in
suit import <path> [--as <name>] [--kind <kind>]  # Copy a skill dir, or a commands/agents/rules .md, into the library
suit show <suit> [--json]              # Components, review state, pins, what was left out
suit list [--json]                     # Every suit with its origin and review state
suit status [--json]                   # The sessions `suit run` started in this directory (latest 5)
suit review <suit>                     # Review a suit's changes and approve or refuse them
suit run [suit] [-- <claude args>]     # Launch ONE session wearing the suit
suit resume [session-id]               # Resume a conversation in the suit it was born with
suit prune [--dry-run]                 # Remove cached builds and package copies nothing needs any more
suit migrate [--dry-run]               # Copy legacy suits and library here; ~/.claude is untouched
suit completion <shell>                # bash/zsh completion
```

Legacy commands, which work on `~/.claude/strongsuit` and the global `~/.claude`:

```bash
suit init                              # One-time: migrate existing skills into the library (backup first)
suit restore                           # Put the active skills dir back to its pre-init state
suit tailor <suit> [flags]             # Edit a legacy suit: picker, or --skills a,b / --add x --remove y
suit sets                              # List every defined set; mark the currently active one
suit adopt [--to <suit>]               # Library skills installed by other tools (marketplace, npx skills)
suit up <suit>                         # Atomically activate a suit (use <set> is an alias)
suit off                               # Deactivate all managed entries
suit install <source> [--yes]          # Fetch a remote suit (owner/repo[@ref], URL, dir) through review
suit sync <suit> [--yes]               # Re-fetch; drifted components blocked until re-reviewed
suit enable <skill>                    # Turn on one skill (outside any set)
suit disable <skill>                   # Turn off one skill
suit legacy-show <suit>                # Legacy manifest: active state, dangling components flagged
suit legacy-status [--short]           # Worn suit, .suitrc here, attention items
suit legacy-list                       # Legacy library with on/off + token estimates
suit legacy-import <path> [--as <name>]  # Copy a skill into the legacy library
suit legacy-migrate                    # Relocate a skillsets/agentsuit root (run before suit migrate)
```

Most legacy commands accept `--project` to target `./.claude/skills` (repo-local) instead of the global `~/.claude/skills`. The core commands don't take `--project`: they never write to `~/.claude` or `./.claude`.

### Scripting and CI

Every command is scriptable without a terminal:

- `suit tailor <set> --skills a,b,c` defines a set non-interactively (the flag names the full set and overwrites without prompting).
- `suit up/install/sync --yes` accept every reviewed component except code-executing ones (hooks); add `--approve-code-execution` to accept those too. `--yes` never re-approves content that drifted from its approved pin.
- A command that would need a prompt on a non-TTY without these flags fails with guidance instead of hanging.
- `--no-input` never prompts, even in a terminal: what needs an answer waits (`run`, `resume`, `review`) or fails with guidance.
- Errors go to stderr. An unknown command exits 2.

**Exit codes:**

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | error (a validation failure, an unreadable lock, claude didn't start) |
| `2` | usage: an unknown command, no suit named, an unknown suit or session, a missing argument |
| `3` | the suit needs review: run `suit review <suit>` |
| `4` | blocked: a refused `claude` argument, a missing `claude`, or a security loss not consented to |
| `5` | refused: you said no to a restriction in the review |

`suit run` and `suit resume` otherwise exit with the `claude` session's own exit code; a session killed by a signal maps to `128+signal`.

## Session behavior

- **New sessions read the current state of `.claude/skills`.** Activating, deactivating, or even editing a skill's description are all visible to a session started afterwards.
- **Resumed sessions keep the skill context from when they started.** A resumed session replays the conversation prefix — including skills — from session creation time. Live mid-conversation switches are **not** visible to the running session.
- **Practical guidance:** Switch suits, then start a fresh session — or bind sessions explicitly with `suit run`/`suit resume`, which also keeps MCP isolation intact across resumes.

## Limitations

- **Token estimates are approximations.** `bytes / 4` over the whole file. Directionally useful for comparing skills, not a precise measurement. Do not present it as a measurement in marketing.
- **Windows uses junctions.** Directory links are created as junctions (no Developer Mode needed); single-file components use file symlinks, which may require Developer Mode or elevation on some setups.
- **Switching is manual, not automatic.** The tool does not detect what kind of work you are doing and adjust. That is intentional — implicit switching would be unpredictable.
- **Per-session skills are additive**, not exclusive — see [docs/session-isolation.md](docs/session-isolation.md) for the measured details.
- **Bare `claude --resume` bypasses the suit binding.** Skills survive a resume, MCP flags do not. Always resume suit-launched conversations with `suit resume` or `suit run --continue`; no hook can protect a bare resume.

## Support the project

If strongsuit saves you time, star the repo and tell one colleague. Bug reports and honest reviews of the safety model are the most useful contribution. Sponsor links land with the 1.0.0 release.

## About

Version 1.0.0. Built with TypeScript, compiles to a standalone CLI. Licensed under MIT.

For how per-session isolation was measured (not assumed), see [docs/session-isolation.md](docs/session-isolation.md).
