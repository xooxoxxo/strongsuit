# Getting started

strongsuit (`suit`) puts a named set of skills, commands, agents, rules, MCP servers, hooks, and permissions on **one session**. Your own Claude Code and Codex setup stays unchanged.

## Install

::: code-group

```bash [npm]
npm install -g strongsuit
suit --version
```

```bash [from source]
git clone https://github.com/xooxoxxo/strongsuit
cd strongsuit
npm install && npm run build
npm link
suit --version
```

:::

Use Node 20.17+ on 20.x or 22.13+ on 22.x. Set up Claude Code or Codex separately.

## 1. Make a suit

Replace `docx,pptx` with names from `suit library`, or start empty with `suit new coding`.

```bash
suit new coding --skills docx,pptx
```

This creates `~/.strongsuit/suits/coding/suit.yaml`. If a skill is only in `~/.claude/skills`, `suit new` copies it into `~/.strongsuit/library` and leaves the original alone.

## 2. Review it

```bash
suit review coding
```

Review pins content in `suit.lock` so strongsuit can detect changes. For suits made with `suit new`, files and tighter permissions usually update automatically. One prompt covers changes such as new MCP servers, hooks or wider access. Use `suit review` to reconsider a refusal.

Without a terminal or with `--no-input`, `suit run` exits 3 for an unreviewed suit. Later, only changes needing approval wait for `suit review`.

## 3. Run a session

```bash
suit run coding                          # Claude Code
suit run coding -- -p "review this PR"   # agent args go after --
suit run coding codex                    # the same suit on Codex
```

`suit run` hides your skills, plugins and MCP servers where possible. Check the launch messages for exceptions. `inherit: ambient` keeps supported items. [Codex suits](/guide/codex) support fewer features and cannot run on native Windows.

A `.suitrc` only suggests a suit. See [Per-session suits](/guide/sessions) for details.

## 4. Resume it

```bash
suit resume
```

From the original directory, use `suit resume` or `suit run --continue` to resume with the same suit. Even `suit resume <id>` requires that directory. Bare `claude --resume` and `codex resume` skip the suit.

## Where everything lives

```
~/.strongsuit/
├── library/                  # copied skills, commands, agents, rules, MCP servers
├── suits/<name>/suit.yaml    # your suit manifests
├── suit.lock                 # content pins for approved items
├── snapshots/                # approved snapshots
└── sessions/                 # session records for suit resume
```

## Older commands

Legacy suits live in `~/.claude/strongsuit`. `suit legacy-list` shows skill status. `suit tailor <name>` edits a suit. `suit up <name>` activates it for new Claude Code sessions. `suit off` deactivates it. Both support `--project`.

- `suit init` backs up the skills folder first, preserving links. It moves skill folders into the legacy library and links them back. It can redirect external skill links through the library without moving their targets. It skips stray files.
- `suit restore` restores missing entries and managed links in `~/.claude/skills` from the latest backup. Other entries stay put.
- `suit install owner/repo` fetches a remote suit through quarantine and [review](/guide/review). To run it with `suit run`, run `suit migrate` and then `suit review <suit>`.
- `suit migrate` copies legacy suits and your library to `~/.strongsuit`. `~/.claude` is untouched.

## Next steps

- [Suits](/guide/suits) — manifests and component types
- [Per-session suits](/guide/sessions) — isolation and resume details
- [Suits on Codex](/guide/codex) — Codex behavior and limits
- [Commands reference](/reference/commands) — flags and exit codes
- [Safety model](/guide/safety) — ownership and review guarantees
