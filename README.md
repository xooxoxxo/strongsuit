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

> **Describes the next release.** strongsuit 1.0.0 on npm still has the old commands; see [RELEASE-NOTES](RELEASE-NOTES.md).

```bash
npm install -g strongsuit            # gives you the `suit` command

suit new coding --skills docx,pptx   # a suit; a skill only in ~/.claude/skills is copied in
suit review coding                   # approve what it loads and runs
suit run coding                      # ONE session wears it; nothing global changes
```

Coming from 1.0.0: `suit migrate` copies your suits over, then `suit review <suit>` each one.

There is also a [desktop app for macOS](desktop/README.md), a tick grid of your suits (part of the next release; build it from source).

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

> **Describes the next release.** strongsuit 1.0.0 on npm still has the old commands; see [RELEASE-NOTES](RELEASE-NOTES.md).

```bash
suit run writing                                 # one session wears 'writing'
suit run writing -- -p "draft the launch post"   # claude args go after --
suit resume                                      # resume, re-dressed in the suit it was born with
suit run writing codex                           # the same suit on Codex
```

**Codex** works too, with limits: MCP servers with secrets or over sse/ws, hooks, commands and agents don't carry over, and resume brings back the session's first thread. See [Suits on Codex](https://xooxoxxo.github.io/strongsuit/guide/codex.html). The rest of this section is about Claude Code.

`suit run` compiles the suit into a cached build and launches `claude` with it: skills, commands and agents as a plugin, rules as an appended system prompt, **exactly** the suit's MCP servers, and its hooks and permissions in session settings. Nothing in `~/.claude` is written.

- **Your own skills, plugins and MCP servers are hidden** in that session (`inherit: ambient` keeps them). What stays active from your Claude config is listed at launch.
- **A suit runs once reviewed.** An unreviewed one asks in a terminal and exits 3 without one.
- **`.suitrc` only suggests.** `suit run` with no suit named prints the suggestion and exits 2.
- **Arguments that would undo the suit exit 4** before anything runs: the MCP, settings, plugin, agent and system-prompt flags, `--bare`, and the permission-skipping and session flags ([full list](https://xooxoxxo.github.io/strongsuit/reference/commands.html)).
- **MCP does not survive a bare resume.** strongsuit records each session's suit, so `suit resume` and `suit run --continue`, run in the session's directory, re-dress it. Bare `claude --resume` gets the ambient config back; no hook can prevent that.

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
suit run [suit] [harness] [-- <args>]  # Launch ONE session wearing the suit (harness: claude or codex)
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
| `4` | blocked: a refused harness argument, a missing harness, a login or project config the suit can't run with, or a security loss not consented to |
| `5` | refused: you said no to a restriction in the review |

`suit run` and `suit resume` otherwise exit with the `claude` session's own exit code (so 3–5 can also be claude's: check stderr); a session killed by a signal maps to `128+signal`.

## Session behavior

- **New sessions read the current state of `.claude/skills`.** Activating, deactivating, or even editing a skill's description are all visible to a session started afterwards.
- **Resumed sessions keep the skill context from when they started.** A resumed session replays the conversation prefix — including skills — from session creation time. Live mid-conversation switches are **not** visible to the running session.
- **Practical guidance:** Switch suits, then start a fresh session — or wear a suit for one session with `suit run`; `suit resume` keeps it, MCP included.

## Limitations

- **Token estimates are approximations.** `bytes / 4` over the whole file. Directionally useful for comparing skills, not a precise measurement. Do not present it as a measurement in marketing.
- **Windows uses junctions.** Directory links are created as junctions (no Developer Mode needed); single-file components use file symlinks, which may require Developer Mode or elevation on some setups.
- **Switching is manual, not automatic.** The tool does not detect what kind of work you are doing and adjust. That is intentional — implicit switching would be unpredictable.
- **Per-session hiding has limits.** Own config `suit run` can't hide stays active and is listed at launch — see [docs/session-isolation.md](docs/session-isolation.md) for the measured details.
- **Bare `claude --resume` bypasses the suit binding.** Resume suit-launched conversations with `suit resume` or `suit run --continue`; no hook can protect a bare resume.

## Support the project

If strongsuit saves you time, star the repo and tell one colleague. Bug reports and honest reviews of the safety model are the most useful contribution. Sponsor links land with the 1.0.0 release.

## About

Version 1.0.0. Built with TypeScript, compiles to a standalone CLI. Licensed under MIT.

For how per-session isolation was measured (not assumed), see [docs/session-isolation.md](docs/session-isolation.md).
