# Unreleased

## Breaking changes

- `suit new`, `show`, `status`, `list` and `import` are now the core commands
  on the strongsuit home (`~/.strongsuit`). The old ones are `suit tailor`,
  `legacy-show`, `legacy-status`, `legacy-list` and `legacy-import`;
  `status --short` is now `legacy-status --short`.
- `suit run` and `suit resume` read the new home. A 1.0.0 suit needs
  `suit migrate`, then `suit review <suit>`, before it runs.
- A `.suitrc` no longer selects a suit: `suit run` with no suit named prints
  the suggestion and exits 2.
- In a `suit run` session your own skills, plugins and MCP servers are hidden,
  a same-named skill included; they are no longer added to the suit's.
  `inherit: ambient` in the suit keeps them.
- `claude` arguments that would undo the suit (MCP, settings, plugin, agent
  and system-prompt flags, `--bare`, permission-skipping and session flags)
  are refused with exit 4.
- New exit codes: 2 usage, 3 the suit needs review, 4 blocked (a refused
  argument, no `claude`, a security loss not consented to), 5 a restriction
  refused in review. `suit run` and `suit resume` otherwise pass on claude's
  own code, which can also be 3–5: check stderr.
- On Claude a stdio MCP server's `cwd` isn't applied, so a suit that sets one
  is a degraded-security loss and needs `--allow-degraded-security <digest>`.
  The digest includes the claude version, so it changes with each claude
  update.

## Other changes

- `suit run <suit> codex` launches a Codex session wearing the suit, and
  `suit resume` brings the thread back. Checked on codex-cli 0.173.0. Limits:
  https://xooxoxxo.github.io/strongsuit/guide/codex.html

- `suit migrate` now copies the legacy suits, library and CLAUDE.md fragments
  from `~/.claude/strongsuit` into the strongsuit home and leaves `~/.claude`
  untouched (`--dry-run` prints the plan). The old relocation of a
  `skillsets`/`agentsuit` root is now `suit legacy-migrate`.
- Legacy commands print their errors on stderr. Errors in `add`, `remove`,
  `use` and `legacy-import` now exit 1 (they exited 0).
- The legacy commands' Claude home is set with `STRONGSUIT_LEGACY_HOME`
  (default `~/.claude`), no longer with `STRONGSUIT_HOME`, which now names the
  strongsuit home (`~/.strongsuit`).

# strongsuit 1.0.0

First public release. `npm install -g strongsuit` gives you `suit`.

## What a suit is

A named bundle of Claude Code customization: skills, commands, agents, rules, CLAUDE.md fragments, MCP servers, plugins, and hooks. One command dresses your agent for the task; switching is atomic and reversible, and your library is never deleted.

## Highlights

- **`suit up <name>`** — atomic, exclusive activation across every component type, with rollback on failure. File surfaces switch via symlinks; JSON surfaces (MCP, plugins, hooks) go through an ownership ledger that never touches keys it does not own, detects foreign edits by hash, and backs up before first touch.
- **Review pipeline for remote suits** — `suit install owner/repo` fetches into quarantine; nothing lands outside it until each component is reviewed and approved. Components are risk-classed: prompt-surface (skills, commands, agents, rules, CLAUDE.md), process/network (MCP, plugins), and code-executing (hooks).
- **Lockfile pinning** — approval attaches to content, not names. Approved components are pinned by hash in `suit.lock`; unchanged content activates silently, changed content is blocked with a diff until re-reviewed. `suit sync` re-fetches and delta-reviews only what drifted.
- **Per-session suits** — `suit run <name>` launches one Claude session wearing a suit with zero global mutation: skills via an ephemeral plugin dir, MCP via strict config replacement. `.suitrc` names a directory's suit; the session map re-dresses resumed conversations in the suit they were born with (`suit resume`).
- **Init backup** — `suit init` snapshots the active directory first; `suit restore` returns it to the pre-init state.
- **Scriptable** — `suit new <set> --skills a,b,c`, `--yes`, documented exit codes; non-TTY paths fail with guidance instead of hanging.

## ⚠️ Review semantics — read before scripting

Review guards the REMOTE boundary. Content you put on your own machine (init-adopted skills, imports, hand-written manifests) activates without prompts — `suit up` of a local suit asks nothing, and local hooks activate with their full command printed. Content fetched by `suit install`/`suit sync` is always reviewed: `--yes` approves everything there **except code-executing components** (hooks) — those take the separate, explicit `--approve-code-execution` flag — and `--yes` never re-approves content that drifted from its approved pin. Drift always needs a human.

## Honest limits

- Plugin-delivered skills are **additive** per session — `suit run` layers on top of the ambient global/project set; it prints what the baseline contributes.
- Bare `claude --resume` bypasses the wrapper: skills survive, MCP isolation does not. Resume suit-launched conversations with `suit resume` or `suit run --continue`.
- Token figures are estimates (`bytes / 4`), for comparing skills — not measurements.
