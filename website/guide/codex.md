# Suits on Codex

::: info Describes the next release
strongsuit 1.0.0 on npm still has the old commands; see [RELEASE-NOTES](https://github.com/xooxoxxo/strongsuit/blob/main/RELEASE-NOTES.md).
:::

```bash
suit review coding
suit run coding codex                  # one Codex session wears 'coding'
suit run coding codex -- "fix the test"  # codex args go after --
suit resume                            # the same thread, in the same suit
```

Checked against `codex-cli 0.173.0`. Other versions launch with an "untested" note. macOS and Linux are checked in CI. **Windows isn't supported yet:** `suit run <suit> codex` refuses with a message there (npm's `codex.cmd` shim can't be spawned, and the generated home links your `auth.json`, which needs Developer Mode). Use macOS, Linux or WSL.

Each conversation gets its own generated `CODEX_HOME` in the strongsuit home. Your `~/.codex` (or `$CODEX_HOME`) is read, never written.

## What the suit controls

| Part of the suit | On Codex |
|---|---|
| Skills | Copied into the generated home. Your skills in `~/.agents/skills`, the repo's `.agents/skills`, a trusted project's `.codex/skills` and the admin `/etc/codex/skills` are switched off, by their path and by the real path of a symlink. |
| MCP servers | The suit's servers. Yours, and a trusted project's, are listed as disabled. |
| Plugins | Yours are disabled, with the servers they bundle. |
| Rules | Developer instructions and the generated `AGENTS.md`. |
| `filesystem` | `-s` (`read-only`, `workspace-write`, `danger-full-access`). |
| `network` | `sandbox_workspace_write.network_access`, and `web_search = "disabled"` for `deny`, because web search is network access. `deny` with `filesystem: full` can't be enforced (no sandbox): the launch is blocked unless you pass `--allow-degraded-security <digest>`. |
| `shell` | `deny` turns the shell tool off; `prompt` is approval policy `on-request`; `allow` is `never`. |
| `tool_deny` | `mcp__<server>__<tool>` becomes `disabled_tools` on that server: one of the suit's, or one of yours under `inherit: ambient`. Any other name (`WebFetch`, `apply_patch`, `web_search`) can't be denied on Codex: each one blocks the launch unless you pass `--allow-degraded-security <digest>`. |

`inherit: ambient` keeps your MCP servers, plugins and `~/.agents` skills instead of hiding them.

## Secrets for MCP servers

A `${…}` reference in a stdio server's `env` or an http server's `headers` is resolved at every launch and resume, on your machine, and handed to Codex through its environment. Nothing resolved is written to disk. A reference that can't be read blocks the launch, as on Claude.

- A stdio `env` value reaches the server under the same name. Two servers that need the same name for different values: the second is skipped and named at launch.
- `Authorization: Bearer ${…}` on an http server is passed as the bearer token; any other header holding a reference is passed as an environment-sourced header.
- A name Codex or strongsuit sets itself (`CODEX_*`, `OPENAI_*`, `STRONGSUIT_*`, `PATH`, `HOME`) can't carry a secret: that server is skipped.
- The delivered variables are kept out of the shell tool's environment, through your `shell_environment_policy` in the generated home (in the `exclude` list, or in `filters` if that is what you use). A trusted project's `.codex/config.toml` that sets `shell_environment_policy`, or `-c shell_environment_policy…`, is refused while the suit delivers a secret. The variable a reference reads from (`${MY_TOKEN}`) is your own, and stays as visible as it is without the suit.

## What a suit can't carry yet

- **MCP servers with a secret reference** (`${…}`) in `command`, `args`, `cwd` or `url` are skipped. Put the reference in a stdio server's `env` or an http server's `headers` instead.
- **`sse` and `ws` MCP servers** are skipped. Codex has stdio and streamable HTTP.
- **Hooks.** A suit with a required hook doesn't launch without `--allow-degraded-security <digest>`. An optional hook is skipped.
- **Commands and agents** are skipped.

Each skipped item is named at launch. `--strict` turns a skip into a refusal.

## What stays yours

Carried into the generated home: your model, model providers and base URL, reasoning effort, plugin marketplaces and entries, trust for the launch directory, your login, and what only restricts:

- your exec-policy rules, `rules/*.rules` (copied; they hold no credentials), so a command you marked `forbidden` or `prompt` still is one in a suit session;
- your `approval_policy`, `sandbox_mode`, `approvals_reviewer = "user"` and `shell_environment_policy`, unless the value would widen (`approval_policy = "never"`, a full-access sandbox). The suit's profile wins on every axis the suit sets.

The launch banner lists each of these as "also active".

**Not** carried: your Codex home's `AGENTS.md`, hooks, `notify`, `[features]`, prompts, and the skills in its `skills/` folder. Your hooks don't run in a suit session.

The repo's `AGENTS.md` is loaded as usual, and the launch banner lists it as "also active". Bundled Codex skills are switched off when your Codex home has them on disk.

### A trusted project's config

Codex puts a trusted project's `.codex/config.toml` **above** the suit's profile. So a launch or resume is refused (exit 4) when that file would override the suit: the approval policy or reviewer, the shell tool, network access or extra writable folders, one of the suit's MCP servers, or something the suit hides. Its other settings apply.

The refused keys also include `sandbox_mode`, `default_permissions`, `permissions`, `web_search`, `tools`, `skills.bundled`, any `[features]` key, `profile(s)`, `developer_instructions` and `projects`.

A directory you haven't trusted is written into the generated home as `untrusted`, so Codex doesn't offer to trust it and doesn't load its project config. Trust it in your own `~/.codex/config.toml` first if you want the project's config to apply; the check above then covers it.

In a folder Codex doesn't trust, Codex shows a **Folder access** screen. Press Enter (*Open restricted*). Esc opens Codex's Agent Command Center; Ctrl-C quits. Opening restricted doesn't change your saved trust.

## Turned off in every suit

A suit turns off three Codex features, and `--enable` or `-c features.<name>` can't turn them back on:

- `apps`: your ChatGPT connectors (Gmail, Drive, GitHub…) as tools. The launch banner lists them as hidden.
- `tool_suggest`: offers to install apps and plugins mid-session.
- `skill_mcp_dependency_install`: adds an MCP server a skill asks for into the session's home.

Codex's update prompt is off too, so a suit launch never offers `npm install -g`.

## Login

Codex must be logged in with **file storage**, or `OPENAI_API_KEY` must be set. The generated home holds a link to your `auth.json`; strongsuit never reads or copies it.

- A login kept in the system keyring (`cli_auth_credentials_store = "keyring"`) is refused.
- If Codex replaces the link with its own file during a session, strongsuit warns you when it exits. Run `codex login` in your own Codex home.

## Resume

`suit resume` runs `codex resume <thread>` in the conversation's own home. Run it from the directory the session started in. A bare `codex resume` doesn't see these threads, because they live in the generated home.

Limits:

- **The first thread wins.** A session resumes the first thread started in its home. A thread you open later with `/new` isn't the one `suit resume` brings back.
- **No thread, nothing to resume.** If you quit before Codex recorded a thread, a bare `suit resume` takes the last session with the same harness and suit that has one. With none, it says so; name a session with `suit resume <id>`.
- **Provider and endpoint changes are refused.** A thread's history isn't sent to another model provider, or to the same provider at another URL. Restore it, or start a fresh thread with `suit run`.
- **Suit changes keep old context.** If the suit changed, old instructions and skill descriptions stay in the thread's history. A fresh thread is the way to clear them.
- Your account isn't compared: switching logins resumes the thread under the new one.

## Arguments

Arguments after `--` go to Codex. Only the flags of the checked version are passed on (`-c`, `--enable`, `--disable`, `-i`, `-m`, `--oss`, `--local-provider`, `-s`, `-a`, `--add-dir`, `--search`, `--no-alt-screen`, `--no-daemon`, `--strict-config`, `-h`, `-V`); any other flag is refused, because a newer Codex may add one that undoes the suit. These are refused with exit 4: `-p`/`--profile`, `--ignore-user-config`, `--yolo` and the other bypass flags, `--approve-for-me`, `-s danger-full-access`, `--enable`/`--disable shell_tool`, `--enable apps`, `--enable tool_suggest`, `--enable skill_mcp_dependency_install`, `-C`/`--cd`, `--worktree`, `--remote`, `--cloud`, `--env`, `--last`, `--all`, any `codex` subcommand, and `-c` on anything the suit owns (`mcp_servers`, `skills`, `plugins`, `projects`, `profile`, `developer_instructions`, `sandbox…`, `approval_policy`, `approvals_reviewer`, `permissions`, `features.shell_tool`, `features.apps`, `features.tool_suggest`, `features.skill_mcp_dependency_install`). `--full-auto` is refused like any other flag Codex 0.173.0 doesn't have.

Some are refused only when the suit sets the matching permission: `-a never` (shell), `-s` and `--add-dir` (filesystem), `--search`, `-c web_search…`, `-c tools…` and `--enable web_search…` (network).

`codex exec` is not available through `suit run`.
