# Commands

::: info Describes the next release
strongsuit 1.0.0 on npm still has the old commands; see [RELEASE-NOTES](https://github.com/xooxoxxo/strongsuit/blob/main/RELEASE-NOTES.md).
:::

```
suit <command> [args] [flags]
```

Global flags: `--project` targets `./.claude/*` (repo-local) instead of `~/.claude/*`. Applies to most legacy commands; the core commands don't take it.

**Exit codes:**

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | error (a validation failure, an unreadable lock, claude didn't start) |
| `2` | usage: an unknown command, no suit named, an unknown suit or session, a missing argument |
| `3` | the suit needs review: run `suit review <suit>` |
| `4` | blocked: a refused harness argument, a missing harness, a login or project config the suit can't run with, or a security loss not consented to |
| `5` | refused: you said no to a restriction in the review |

`suit run` and `suit resume` otherwise exit with the harness session's own exit code (so 3–5 can also be the harness's: check stderr); a session killed by a signal maps to `128+signal`.

Errors go to stderr. `--no-input` never prompts, even in a terminal: what needs an answer waits (`run`, `resume`, `review`) or fails with guidance (legacy `tailor`, `up`, `install`, `sync`).

## Setup

### `suit init`
Adopts real skill folders from the active directory into the library and replaces them with symlinks. Takes a byte-for-byte snapshot first. Foreign entries are left alone and reported. Idempotent.

### `suit restore`
Returns the active skills directory to its exact pre-init state from the snapshot. Only replaces managed links or missing entries; entries you changed since init are refused and reported, never overwritten.

### `suit legacy-migrate`
Relocates a legacy `~/.claude/skillsets` or `~/.claude/agentsuit` root to `~/.claude/strongsuit`. One-time, for upgrades from old versions. Run it before `suit migrate`.

### `suit migrate [--dry-run]`
Copies the legacy suits, library and CLAUDE.md fragments from `~/.claude/strongsuit` into the strongsuit home. It only copies: nothing in `~/.claude` is changed or deleted, and anything already there is skipped, so a rerun is safe.

- Skills go to `library/skills/<skill>`; commands, agents and rules keep their kind. A linked entry is copied from its target and named in the output.
- Each suit is converted to a version 2 manifest. Its hooks become Claude hooks (`x-claude.hooks`). A suit installed from a remote keeps that source, so its review asks per item; any other suit counts as one you made here.
- Each CLAUDE.md fragment the suit referenced becomes a rule, `library/rules/<suit>-<name>.md`, in the suit's `rules`. A fragment that can't be found is named in the output; add it as a rule by hand.

Anything it can't take is left out and named in the plan with the reason: a link that points nowhere or outside its own folder, a name the library can't hold, a file that isn't a skill folder or a `.md` file, a suit folder without `suit.yaml`. Files the OS leaves behind (`.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`) are ignored. The other entries still migrate, and a suit that names a left-out entry says so. If a fragment's rule name is taken by other content, a suffix is added (`-2`, `-3`…); your own rules are never changed.

It prints the plan, then `copied <n>, skipped <n>, unreadable <n>, unresolved <n>`. It exits 1 only when nothing could be read. `--dry-run` prints the plan and writes nothing. If `~/.claude/skillsets` or `~/.claude/agentsuit` exists it exits 1: run `suit legacy-migrate` first. Review each migrated suit before its first run.

## Suits

### `suit new <name> [--skills a,b] [--json]`
Creates `suits/<name>/suit.yaml` (a version 2 manifest) and records the suit as one you made here, so its review is one batch. A skill that is not in the library but is in `~/.claude/skills/<skill>` is copied into the library (a copy, never a link) and named in the output. A skill in neither place exits 1 and names it; nothing is written. An existing suit exits 1 and names its file. Review the suit before its first run: `suit review <name>`. With `--json` it prints `{"state":"ok","suit":"<name>"}` and nothing else (no "copied skill" lines); an error prints `{"state":"error","message":"…"}` and exits 1.

### `suit rename <from> <to> [--json]`
Renames `suits/<from>/` to `suits/<to>/`, keeping every file in it, and rewrites the `name` in `suit.yaml` (saving normalizes key order and drops YAML comments, as `suit edit` does). The suit's lock entry moves too and keeps its origin (`local` or `remote`); its pins and snapshot are dropped, so the suit needs `suit review <to>` again. Exits 1, changing nothing, when `<to>` exists, when another suit's `extends` names `<from>` (the message names those suits), when the suit is a link or a version 1 manifest, or when it does not exist. `--json` prints `{"state":"ok","from":"…","to":"…"}`, or the error document.

### `suit delete <suit> [--json]`
Removes `suits/<suit>/` and the suit's lock entry, so the name can be created again. The suit's own MCP servers are first kept in the library, as `suit edit --remove` does; nothing in the library is removed, and cached builds, snapshots and package copies stay until `suit prune`. Exits 1, changing nothing, when another suit's `extends` names it (the message names those suits), when the suit is a link, or when it does not exist. It also refuses, with `suit.yaml can't be read, so its MCP settings can't be kept; fix it or remove the folder yourself`, when the file does not load. `--json` prints `{"state":"ok","suit":"…","kept":[{"server":"db","as":"db-from-web"}]}` (`kept` is empty for a suit without MCP servers), or the error document.

### `suit import <path> [--as <name>] [--kind skills|commands|agents|rules]`
Copies a directory, or a `.md` file for kinds other than skills, into `library/<kind>/<name>`. The default kind is `skills`, and a skill needs `SKILL.md`. It never moves or links: a link is copied from its target. A name already in the library exits 1.

### `suit show <suit> [--json]`
The suit's components, its review state, the pins in the lock (key, hash, how it was approved) and the owners left out at review, with their reasons. An unknown suit exits 2.

Review states, also used by `suit list`:

| State | Meaning |
|---|---|
| `reviewed` | the live suit matches what was approved |
| `changed: <keys>` | items changed, added or removed since the review |
| `changed: <problems>` | no item changed, but a dependency copy is missing or unusable |
| `needs review` | never reviewed |
| `unavailable: <problems>` | the live suit can't be read: its manifest or a component fails to load |

### `suit list [--json]`
Every suit, with its origin (`local`, `remote`, `unknown`) and review state. With no suits, prints `no suits yet: suit new <name>`.

`--json` prints `{ "suits": [{ "name", "origin", "review", "state", "extends", "readOnly", "description" }] }`. `description` is absent when the suit has none. `extends` lists the suits this one extends (`[]` for none). `readOnly` is `true` for a version 1 suit or a linked suit dir. A suit that can't be loaded shows `extends: []` and `readOnly: true`.

### `suit status [--json]`
The sessions `suit run` started in this directory, latest first, up to 5, with suit, harness and start time. When `STRONGSUIT_SESSION_ID` is set (it is inside a suit-launched session), the current session is named and marked.

### `suit sessions [--suit <suit>] [--json]`
Every session `suit run` started, in any directory, newest first. `--suit` keeps those wearing that suit, alone or as part of `a+b`.

`--json` prints `{"state":"ok","sessions":[{"id":"…","suits":["a","b"],"harness":"claude","cwd":"/path","startedAt":"2026-12-01T10:00:00.000Z","running":false}]}`. `startedAt` is when the session was first launched; a resume keeps it. `running` means the recorded process is alive and started when the record says, so a reused process number doesn't count. A record from an older `suit` has no start time, and counts as running only when `ps` shows a process named after the harness. Without `ps`, sessions show as not running. On an error, `--json` prints `{"state":"error","message":"…"}` and exits 1.

`suit rename` rewrites the old name in every session record, so a renamed suit keeps its sessions.

### `suit library [--json]`
Every item in the library (skills, commands, agents, rules), every skill in `~/.claude/skills` that is not in the library yet (`available`), and every MCP server in the library or defined by a suit. Each line shows the kind, the name and the suits that name it, or `-`. Works before the strongsuit home exists. A suit that cannot be loaded is skipped.

`--json` prints:

```json
{
  "items": [
    { "kind": "skills", "name": "alpha", "description": "…", "state": "library", "suits": ["web"] }
  ],
  "mcp": [{ "name": "db", "suits": ["web"], "inLibrary": true, "copies": [{ "name": "db-from-api", "suit": "api" }] }]
}
```

`kind` is `skills`, `commands`, `agents` or `rules`; items sort by kind, then name. `state` is `library` or `available` (kind `skills` only). `description` comes from the item's frontmatter and is absent when there is none. `suits` lists the suits that name the item themselves, not through `extends`. For MCP entries, `inLibrary` says the library has a file for the server, `copies` lists former copies of it (`<name>-from-<suit>`), and `error` is present when the library file can't be read. A former copy that no suit uses under its own name appears only in `copies`. The server's settings are never printed. On an error, `--json` prints `{"state":"error","message":"…"}` and exits 1.

### `suit library remove <kind:name> [--json]`
Deletes an item from the library. It exits 1, deleting nothing, while a suit names the item (the message lists those suits), when any suit can't be loaded (the message names it), or when the item is not in the library. A linked item loses only the link; its target stays. When the library folder or a kind's folder (`library/skills`, `library/mcp`, …) is a link, it exits 1: delete the item in the link's target yourself. It takes one item at a time. Your note on the item stays, so adding it back finds it. `--json` prints `{"state":"ok","kind":"skills","name":"alpha"}`, or the error document.

### `suit info <kind:name> [--json]`
One item: where it is, its description, files, main text, the suits that have it and your note. A ref is as in `suit edit`. It reads nothing outside the item's own folder: a link inside it that leads out, or nowhere, is an error.

`--json` prints:

```json
{ "state": "ok", "kind": "skills", "name": "alpha", "where": "library", "description": "…", "path": "~/.strongsuit/library/skills/alpha",
  "files": [{ "path": "SKILL.md", "size": 47 }], "moreFiles": 0, "text": { "path": "SKILL.md", "content": "…", "truncated": false },
  "suits": [{ "name": "web", "from": "base" }], "notes": "" }
```

`where` is `library`, `available` (a skill only in `~/.claude/skills`) or `suits` (a server only suits define). `files` lists 500 at most; `moreFiles` counts the rest. `text` is `SKILL.md` or the item's `.md`, without its frontmatter, the first 256 KiB; it is absent for a binary file. `suits[].from` is the parent a suit inherits the item from. A server has no `text` and adds `"mcp": {"transport", "command", "args", "cwd", "url", "envNames", "headerNames", "differsIn"}`: the library's settings, or without a library copy those of the first suit that defines it. Values of env entries and headers are never printed, and literal secrets in the command, arguments, folder and address show as `<redacted>`. So do the server's own env and header values where they recur (6 characters or more), values given to `-H` and `-e`, and in any address the user, query values, fragment and key-like path parts. `differsIn` names the suits whose copy differs from the library's. On an error, `--json` prints `{"state":"error","message":"…"}` and exits 1.

### `suit note <kind:name> [--json]`
Sets your note on an item, read from stdin (UTF-8, 64 KiB at most): `echo "for drafts" | suit note skills:alpha`. Blank input removes the note. The item must be in the library, in `~/.claude/skills`, or be a server a suit defines. Notes are kept in `notes/` in the strongsuit home, so they never make a suit need review. `--json` prints `{"state":"ok","kind":"skills","name":"alpha","notes":"for drafts\n"}`, or the error document.

### `suit describe <suit> [--json]`
Sets the suit's `description`, read from stdin (UTF-8, 2 KiB at most): `echo "writing work" | suit describe web`. Line breaks become spaces and the ends are trimmed; blank input removes it. The suit does not need a new review. Saving rewrites `suit.yaml` as `suit edit` does, so YAML comments are not kept. Exits 1 for a read-only suit. `--json` prints `{"state":"ok","suit":"web","description":"writing work"}`, or the error document.

### `suit edit <suit> [--add <kind:name>]... [--remove <kind:name>]... [--from <suit>] [--copy <name>] [--json]`
Adds or removes items of a version 2 suit. A ref is `skills:x`, `commands:x`, `agents:x`, `rules:x` or `mcp:x`; repeat `--add` and `--remove` for several. Removes run before adds. The suit is read once and written once, so a failed edit changes nothing.

- A skill that is only in `~/.claude/skills` is copied into the library first (the original stays), then added. Any other item must already be in the library.
- Adding an item the suit already names, or gets through `extends`, changes nothing and adds a note (`skills:a already in base`). Removing an item only a parent gives exits 1: `skills:a comes from base; edit base`. Removing an item the suit does not have changes nothing and adds a note.
- `--add mcp:<name>` takes the server from the MCP library (`library/mcp/<name>.yaml` in the strongsuit home). With no library copy it exits 1 and names the suits that define the server.
- `--from <suit>` copies the server entry from that suit instead, and saves it to the library if the library has none under that name. It exits 1 when that suit lacks the server.
- `--copy <library name>`, with exactly one `--add mcp:<name>`, takes `<name>` or a former copy `<name>-from-…`. If the suit used other settings for the server before and neither `--copy` nor `--from` is given, it exits 1: `web used other settings for db before: choose --copy db-from-web or --copy db`.
- `--remove mcp:<name>` removes the server from the suit and keeps its settings in the library: under `<name>`, or as `<name>-from-<suit>` (then `-2`, `-3`) when `<name>` holds other settings. Server settings are never printed.
- A read-only suit (a link, or a version 1 manifest) exits 1. If the file changed after `suit edit` read it, nothing is written and it exits 1 with a message containing `changed`; run it again. If the skill was copied and the save then fails, the library keeps the copy.
- The edit leaves the suit needing review. Saving rewrites `suit.yaml` from the parsed manifest, so key order is normalized and YAML comments in a hand-written file are not kept. A run that changes nothing leaves the file untouched.

`--json` prints:

```json
{ "state": "ok", "suit": "web", "added": ["skills:b"], "removed": ["skills:a"], "notes": [], "kept": [] }
```

`added` and `removed` list the `kind:name` refs actually applied. `kept` lists each removed MCP server with the library name holding its settings (`{"server":"db","as":"db-from-web"}`). On an error, `--json` prints `{"state":"error","message":"…"}` and exits 1. Without `--json`, one line per change (`added skills:b`, `removed skills:a`) and the notes.

### `suit usage [--refresh] [--json]`
How often each skill, command, agent and MCP server was used, most used first. It shows the saved index; `--refresh` reads what is new in the logs first and reports `progress <read> <total>` on stderr. If another refresh is running, it shows what is saved so far.

- **What is read:** Claude Code's session logs, in `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. Codex sessions are not read.
- **What is stored:** in `~/.strongsuit/usage/logs.jsonl` (`STRONGSUIT_HOME` moves it), for each log file:
  - its path relative to `projects/`, which includes the project folder's name (made from the project's path) and the session id
  - its size, its modified time and how far it was read
  - the last request id in it, with the output tokens already counted for that request
  - whether it ran in a suit
  - the names of the skills, commands, agents and MCP servers used, with days, counts and output tokens

  No prompt or reply text. A deleted log keeps its entry.
- **How to delete it:** remove `~/.strongsuit/usage`.

Counts are by name, in any Claude Code session, launched by `suit` or not. A skill typed as a slash command counts as the skill. Rules leave no mark in a log, so they are not counted.

`--json` prints:

```json
{ "state": "ok", "updatedAt": "2026-03-12T09:00:00.000Z", "busy": false, "logs": { "read": 2, "total": 2 },
  "items": [{ "kind": "skills", "name": "alpha", "uses": 3, "usesInSuits": 1, "lastUsed": "2026-03-12",
              "outputTokens": 120, "days": [["2026-03-10", 2], ["2026-03-12", 1]] }] }
```

`kind` is `skills`, `commands`, `agents` or `mcp`. `usesInSuits` counts uses in sessions `suit run` started. `days` holds the last 30 days with a use; dates are local. `outputTokens` is only there for skills and MCP servers. `updatedAt` is when the index was last written, `null` if never. `busy` is `true` when another refresh was running. On an error, `--json` prints `{"state":"error","message":"…"}` and exits 1.

`--json` on `show`, `list`, `library`, `info`, `edit`, `note`, `describe`, `new`, `rename`, `delete`, `status`, `sessions` and `usage` prints one JSON document on stdout and nothing else.

## Inspecting

### `suit legacy-list`
Every legacy library skill: on/off state, estimated token cost (`bytes/4` — an estimate, not a measurement), `[external]`/`[manual-only]`/broken-link badges, and an active-total footer. On an empty library, prints the getting-started path instead.

### `suit sets`
All defined sets (suits), the currently active one marked.

## Defining suits

### `suit tailor <name> [flags]`
Edits a legacy suit in `~/.claude/strongsuit`. No flags: interactive picker, pre-checked with the suit's current members (creates or alters). Scripts: `--skills a,b,c` replaces the whole list, `--add x,y`/`--remove z` merge changes — all validated against the library. `add` and `remove` are aliases onto this. MCP servers, plugins and hooks: edit the suit's `suit.yaml` directly.

### `suit legacy-show <name>`
The legacy manifest, human-shaped: skills with live on/off state, commands/agents/rules with resolution checks, MCP servers, plugins, hooks with their full commands. Components that no longer resolve in the library (uninstalled later) are flagged red; `suit up` will skip those with a warning.

### `suit legacy-status [--short]`
Orientation: what you're wearing globally (exact-match suit, or mixed/none, with token estimate and a leaner-set warning past ~2000), what this directory's `.suitrc` wants, the latest suit-launched session here, and attention items — skills toggled off in Claude Code's `/skills` panel, external arrivals, dangling components. `--short` prints one plain line for shell prompts: `coding · 3/12 · ~61tok`.

### `suit adopt [--to <suit>]`
Skills installed by other tools (Claude Code marketplace, `npx skills`, hand-copied) appear as real directories among strongsuit's symlinks — `legacy-list`/`up` notice them in one line, and `adopt` libraries them (snapshot first) and optionally tailors them into a suit.

### `suit legacy-import <path> [--as <name>]`
Copies an external skill folder into the legacy library.

## Activating

### `suit up <suit>` (alias: `use`)
Atomic, exclusive activation of every component type in the manifest. Pinned-and-unchanged components activate silently; drifted ones are blocked with a diff. Failure rolls back to the previous state. Unknown suit → the available suits are listed.

Flags: `--yes` (approve everything except code-executing components; never re-approves drift), `--approve-code-execution` (approve hooks too).

### `suit off`
Deactivates all managed entries — managed symlinks and ledger-owned JSON keys only. Foreign content untouched.

### `suit enable <skill>` / `suit disable <skill>`
Toggle one skill without changing any suit definition.

## Remote suits

### `suit install <source> [--yes] [--approve-code-execution]`
Sources: `owner/repo`, `owner/repo@ref`, a git URL, or a local directory. Fetches into quarantine, reviews every component individually (see [the review guide](/guide/review)), copies approved content into the library, registers the suit, pins approvals in the lockfile. Conflicting names (same name, different content already in your library) are excluded — local wins. Zero trace on abort.

### `suit sync <suit> [--yes]`
Re-fetches the recorded source and delta-reviews: unchanged silent, drift shown with a diff and re-decided. Rejecting a new version keeps the old approved one.

## Per-session

### `suit review <suit> [--update] [--yes] [--allow-young-deps] [--json] [--plan] [--answer]`
Shows what changed since the last review and asks you to approve or refuse it (see [the review guide](/guide/review)).

`--plan` decides nothing: it prints what a review would ask, as one JSON document, for an app to show. The lock and the approved snapshot stay as they are; packages may be downloaded to the cache, because their exact versions are part of what is approved. `waiting` lists what needs a yes or no and `automatic` what a review takes on its own; each entry has its `key`, `change`, `risk`, `text`, `previousText` when it changed, and `optional` (false: a no ends the review). An entry you approved earlier that is left out now is listed with `leftOutBefore: true`: as `new` when unchanged, as `changed` when edited. It waits for your answer, as does anything you refused or a review left out before. `blockers` would refuse the suit, `leftOut` stays out whatever you answer, `parentsFirst` names extended suits to review first, and `fingerprint` changes when anything listed does. `text` and `previousText` show `env` and header values in full, as `suit review` does in a terminal; a literal secret that `suit` recognises is redacted, in what was approved before too. An error prints `{"state":"error","message":"…"}` and exits 1. `--plan` can't be combined with `--yes`, `--update` or `--allow-young-deps`.

`--answer --json` reviews with your answers to a plan, read from stdin as `{"fingerprint":"…","answers":{"<key>":true}}` (at most 1 MiB). Give one `true` or `false` for every key in `waiting` and no other key. Success prints `{"state","revision","inactive","warnings","approved"}`, where `approved` holds the keys you answered `true`. A `false` on an entry that isn't `optional` prints `{"state":"refused","refused":[…],"reasons":[{"key","reason"}]}` and exits 5, where `refused` holds the keys and `reasons` says why for each. Leaving out an optional entry can refuse the suit the same way, when something required (a required hook) runs from it. If what waits is no longer what was listed, it prints `{"state":"changed","message":"…"}` and exits 1: plan again. Every other error prints `{"state":"error","message":"…"}` and exits 1. A refused or failed answer changes neither the lock nor the approved snapshot. Unlike `--plan`, `env` and header values under the usual keys (`env`, `headers`, `http_headers` and Codex's `shell_environment_policy.set`) are not printed (a reason or message that would quote one says `'<hidden>'`); values under other `x-` block key names are. It is refused inside a suit session (`STRONGSUIT_SESSION_ID` set), and it can't be combined with `--plan`, `--yes`, `--update` or `--allow-young-deps`. No option approves everything.

### `suit run <suit> [harness] [-- <harness args>]`
The optional `harness` names the agent to launch on; with none it is `claude`. An unknown name, or one without an adapter yet, exits 2 and names the harnesses that work (today: `claude` and `codex`). `suit resume` and `--continue` take the harness from the session's own record, so a conversation always comes back on the harness it started on; `suit run <suit> <harness> --continue` exits 2 when that differs.

On `codex`, the build, the refused arguments and the limits differ: see [Suits on Codex](/guide/codex). The rest of this section is about `claude`.

Launches one `claude` session wearing the suit, from a cached compiled build: the suit's skills, commands and agents as a plugin, its rules through `--append-system-prompt-file`, exactly its MCP servers, its hooks and permissions in session settings. Your own skills, plugins and MCP servers are hidden (a same-named skill too) unless the suit says `inherit: ambient`; what stays active from your Claude config is listed at launch. Records the session → suit binding. An unreviewed suit asks in a terminal and exits 3 without one. With no suit named it exits 2; a `.suitrc` is only suggested. `--continue` resumes the directory's latest suit-launched session.

Arguments after `--` go to the harness (here `claude`), except these, which exit 4 before anything runs: `--mcp-config`, `--strict-mcp-config`, `--settings`, `--setting-sources`, `--plugin-dir`, `--plugin-url`, `--agents`, `--append-system-prompt(-file)`, `--system-prompt(-file)`, `--bare`, `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`, `--permission-mode bypassPermissions`, `--resume`/`-r`, `--continue`/`-c`, `--session-id`, `--fork-session`, `--no-session-persistence`.

MCP servers with secret references get them through a per-invocation `0600` file in the session's folder, removed on exit. It keeps secrets out of argv, the build, the banner and logs, and the session's file tools are denied it. Secrets from the environment are in claude's own environment, so the agent's shell can read them, until `--clear-env` (planned).

### `suit resume [session-id]`
Re-applies the suit the conversation was **born** with and its MCP flags (which a bare `claude --resume` silently loses). No id → the latest suit-launched session in this directory. Run it from the directory the session started in; elsewhere it exits 2 and names that directory. Sessions launched with bare `claude` are not tracked and are refused by id.

## Misc

### `suit prune [--dry-run]`
Removes from the cache what nothing needs any more: compiled session builds not used for 7 days and named by no running session, package copies no reviewed suit references (kept while a review from the last day may still need them), and leftover temporary folders a day old. It also removes secret files a killed launcher left in a finished session's folder. It prints each path it removes, then the space freed and how many entries it kept. `--dry-run` prints the same with `would remove` and removes nothing. An unreadable lock refuses the run: nothing is removed and it exits 1.

### `suit completion <shell>`
Prints bash or zsh completion script.
