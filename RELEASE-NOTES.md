# strongsuit 1.0.0

First public release. `npm install -g strongsuit` gives you `suit`. It needs Node 20 or later.

A **suit** is a named set of skills, commands, agents, rules, MCP servers, hooks and permissions. One session wears it, and your own Claude Code and Codex setup is not changed.

```bash
suit new coding --skills docx,pptx   # a skill only in ~/.claude/skills is copied in
suit review coding                   # approve what it loads and runs
suit run coding                      # this session wears it
suit run coding codex                # the same suit on Codex
suit resume                          # back into the conversation, in the same suit
```

## What it does

- **One session at a time.** `suit run` hands Claude Code or Codex exactly the suit: its skills and MCP servers, not yours. `inherit: ambient` in a suit keeps yours. What stays active is listed at launch.
- **Review before anything runs.** A suit launches only what you approved, pinned by content. Changes wait for you. Something you refused, or a review left out, comes back only after you say yes.
- **Secrets stay references.** Write `${NAME}` or `${keychain:…}`; a value strongsuit recognises as a secret, written out in a suit, is not launched.
- **A library you can read.** `suit library` lists every item and the suits using it, `suit info` shows one item's details, `suit note` keeps your own notes, `suit describe` describes a suit.
- **Usage.** `suit usage` counts how often each skill, command, agent and MCP server was used, from Claude Code's session logs on your machine.
- **Scriptable.** `--json` on the read and edit commands, `--no-input`, fixed exit codes.

The [documentation](https://xooxoxxo.github.io/strongsuit/) has the [commands](https://xooxoxxo.github.io/strongsuit/reference/commands.html) and the exit codes.

There is also a desktop app for macOS, a tick grid of your suits with a review screen. It is not part of the npm package: [build it from source](https://github.com/xooxoxxo/strongsuit/blob/main/desktop/README.md). It is not signed or notarized.

## Honest limits

- **Bare `claude --resume` and `codex resume` skip the suit.** Claude comes back with your own MCP servers; Codex does not see the suit's threads. Use `suit resume`.
- **Hiding has limits.** Some of your own Claude configuration cannot be hidden from a session; it is [listed](https://github.com/xooxoxxo/strongsuit/blob/main/docs/session-isolation.md) and named at launch.
- **On Claude a stdio MCP server's `cwd` is not applied.** A suit that sets one needs `--allow-degraded-security <digest>`, and the digest changes when Claude Code updates.
- **Codex carries less.** No hooks, commands or agents, no `sse` or `ws` servers, and no secret references in a server's command, arguments or address. A suit with a required hook needs your consent to launch without it. Checked with codex-cli 0.173.0: [details](https://xooxoxxo.github.io/strongsuit/guide/codex.html).
- **Windows.** Codex suits do not work there. Claude suits run without the guard that stops the agent editing strongsuit's own folder. A hook path into strongsuit written with backslashes is refused: use forward slashes.
- **`suit info` hides the credential forms it knows.** Read its output before you share it.
- **Remote suits** are installed with `suit install`, which belongs to the older commands below. To run one with `suit run`, `suit migrate` and then `suit review` it.

## Older commands

`suit init`, `tailor`, `up`, `off`, `install`, `sync` and the `legacy-*` commands switch skills, MCP servers, plugins and hooks in `~/.claude` itself, for every new session. They keep their suits in `~/.claude/strongsuit`, apart from the ones `suit new` makes.

## Coming from an earlier source build

```bash
suit migrate            # copies your suits and library to ~/.strongsuit; ~/.claude is untouched
suit review <suit>      # once for each suit, before it runs
```

- `new`, `show`, `status`, `list`, `import`, `run` and `resume` now work on `~/.strongsuit`. The old ones are `tailor`, `legacy-show`, `legacy-status`, `legacy-list` and `legacy-import`.
- A `.suitrc` only suggests a suit; `suit run` with no suit named exits 2.
- A session hides your own skills, plugins and MCP servers instead of adding the suit's to them.
- `claude` arguments that would undo the suit are refused with exit 4.
- `STRONGSUIT_HOME` now names `~/.strongsuit`; the older commands' Claude home is `STRONGSUIT_LEGACY_HOME`.
