# Per-session suits

::: info Describes the next release
strongsuit 1.0.0 on npm still has the old commands; see [RELEASE-NOTES](https://github.com/xooxoxxo/strongsuit/blob/main/RELEASE-NOTES.md).
:::

`suit up` changes what *every* new session sees. `suit run` dresses **one session** and leaves everything else alone:

```bash
suit review writing                       # once: approve what the suit loads and runs
suit run writing                          # this session wears 'writing'
suit run writing -- -p "draft the post"   # claude args go after --
suit run writing claude                    # name the harness (claude is the default)
suit run writing codex                     # the same suit on Codex
```

This page describes Claude Code; [Suits on Codex](/guide/codex) covers what differs there.

Nothing under `~/.claude` is written or linked. The suit is compiled once into a cached build (`suit prune` clears old ones) and handed to `claude` with flags.

What the session gets:

- **Skills, commands, agents** from the suit, as a plugin.
- **Rules**, appended to the system prompt (`--append-system-prompt-file`).
- **Exactly the suit's MCP servers**: strict replacement. A suit with no MCP servers means a session with none, even if your machine has fifty configured.
- **The suit's hooks and permissions** in a session settings file.

Your own skills and plugins are hidden for that session, a same-named skill included (the suit's copy stays). `inherit: ambient` in the suit keeps them. What stays active from your Claude config is listed at launch.

An unreviewed suit asks in a terminal and exits 3 without one (or with `--no-input`).

Arguments that would undo the suit exit 4 before anything runs; the list is under [`suit run`](/reference/commands#per-session).

## `.suitrc`: a suggestion

```bash
echo writing > .suitrc
suit run          # no suit named: suggests 'suit run writing' and exits 2
```

One suit name per file, `#` comments allowed. Nearest ancestor wins. Until trusted repo selection lands, a `.suitrc` only suggests; it never picks the suit for you.

## Resume: the part that actually matters

Two measured facts shape everything here:

1. **Skills are sticky across resume.** The conversation prefix replays, so a session keeps the skills it was born with — free.
2. **MCP is not.** MCP servers are live connections re-established from flags at process start. Resume a conversation without its flags and it silently regains **every ambient MCP server** while the skills half still looks right.

So every `suit run` records its session → suit binding, and:

```bash
suit resume                # latest suit-launched session in this directory
suit resume <session-id>   # a specific one, from the directory it started in
suit run --continue        # same as bare resume
```

re-applies the suit **it was born with** — not whatever `.suitrc` says now — and its MCP flags.

To keep the binding intact, session flags (`--resume`, `-c`, `--session-id`, `--fork-session`) are refused after `--`: use the wrapper commands.

## The honest limitation

- **Bare `claude --resume` bypasses everything.** No hook can intercept it. Skills survive; MCP isolation evaporates. If a conversation matters, resume it with `suit resume`.

The resume facts were established by measurement (codeword round-trips and MCP tool counts on real sessions). Details: [`docs/session-isolation.md`](https://github.com/xooxoxxo/strongsuit/blob/main/docs/session-isolation.md).
