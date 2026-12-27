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

Requires Node 20 or later.

## 1. Make a suit

```bash
suit new coding --skills docx,pptx
```

This creates `~/.strongsuit/suits/coding/suit.yaml`. If a skill is only in `~/.claude/skills`, `suit new` copies it into `~/.strongsuit/library` and leaves the original alone.

## 2. Review it

```bash
suit review coding
```

Review approves what the suit will load and run, and pins each item by content in `suit.lock`. It asks so nothing runs until you approve it, and so later changes wait for you instead of running quietly.

For a suit you made with `suit new`, files (skills, commands, agents, rules) and narrower permissions are taken automatically. MCP servers, hooks, wider permissions, removed restrictions, and items you refused or left out before ask once together. Without a terminal, or with `--no-input`, an unreviewed suit exits 3 on `suit run`, and later changes wait until you run `suit review`.

## 3. Run a session

```bash
suit run coding                          # Claude Code
suit run coding -- -p "review this PR"   # agent args go after --
suit run coding codex                    # the same suit on Codex
```

`suit run` launches the session with the suit's items and hides your own skills, plugins, and MCP servers (`inherit: ambient` keeps them). What stays active is listed at launch. Codex carries fewer features and does not run on Windows yet; see [Suits on Codex](/guide/codex).

A `.suitrc` only suggests a suit. See [Per-session suits](/guide/sessions) for details.

## 4. Resume it

```bash
suit resume
```

Run `suit resume` in the directory the session started in (or pass a session id). `suit run --continue` does the same. Bare `claude --resume` and `codex resume` skip the suit.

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

`suit init`, `legacy-list`, `tailor`, `up`, `off`, and `install` change `~/.claude` directly for every new session, keeping suits in `~/.claude/strongsuit`. Most take `--project` for `./.claude/skills`.

- `suit init` takes a byte-for-byte snapshot first, moves skills into `~/.claude/strongsuit/library`, and links them back. It leaves foreign symlinks and stray files alone and reports them.
- `suit restore` puts `~/.claude/skills` back to its pre-init state, leaving entries you changed since.
- `suit install owner/repo` fetches a remote suit through quarantine and [review](/guide/review). To run it with `suit run`, run `suit migrate` and then `suit review <suit>`.
- `suit migrate` copies legacy suits and your library to `~/.strongsuit`. `~/.claude` is untouched.

## Next steps

- [Suits](/guide/suits) — manifests and component types
- [Per-session suits](/guide/sessions) — isolation and resume details
- [Suits on Codex](/guide/codex) — Codex behavior and limits
- [Commands reference](/reference/commands) — flags and exit codes
- [Safety model](/guide/safety) — ownership and review guarantees
