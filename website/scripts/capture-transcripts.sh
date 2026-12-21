#!/usr/bin/env bash
# Records real `suit` CLI output for the website figures (website/.vitepress/theme/figure/transcripts.ts).
# Everything runs in a throw-away sandbox: HOME, the strongsuit home and the cache all point into a
# fresh temp dir, and stub `claude` / `codex` binaries stand in for the harnesses. Nothing here touches
# the real ~/.claude, ~/.claude.json, ~/.strongsuit or ~/.cache/strongsuit.
#
# Usage: website/scripts/capture-transcripts.sh [temp-parent-dir]
# Prints the temp dir at the end; read $T/out/*.txt, then delete it (the cache is read-only: chmod -R u+w "$T" first).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PARENT="${1:-${TMPDIR:-/tmp}}"
mkdir -p "$PARENT"
T="$(mktemp -d "$PARENT/ss-capture.XXXXXX")"
T="$(cd "$T" && pwd -P)"

export HOME="$T/home"
export STRONGSUIT_HOME="$T/ss"
export STRONGSUIT_LEGACY_HOME="$T/legacy"
export STRONGSUIT_CACHE="$T/cache"
export XDG_CACHE_HOME="$T/xdg"
export NO_COLOR=1 FORCE_COLOR=0
mkdir -p "$HOME" "$T/bin" "$T/out" "$T/work"

# --- stub harnesses -----------------------------------------------------
# The probe runs `claude --version`, `claude --help` (must list the flags strongsuit needs) and
# `claude plugin validate --help`; a launch prints its argv and exits 0.
cat > "$T/bin/claude" <<'STUB'
#!/usr/bin/env bash
case "${1:-}" in
  --version) echo "2.1.336 (Claude Code)"; exit 0 ;;
  --help) cat <<'HELP'
Usage: claude [options] [command] [prompt]

Options:
  --settings <file-or-json>      Path to a settings JSON file
  --mcp-config <configs...>      Load MCP servers from JSON files
  --strict-mcp-config            Only use MCP servers from --mcp-config
  --agents <json>                JSON object defining custom agents
  --plugin-dir <path>            Load plugins from a directory
  --append-system-prompt-file <file>  Append a system prompt from a file
  --session-id <uuid>            Use a specific session ID
  -r, --resume [value]           Resume a conversation
HELP
    exit 0 ;;
  plugin) exit 0 ;;
esac
# A launch (`suit run … -- --version`) passes the caller's `--version` through, as the real claude answers it.
for a in "$@"; do [ "$a" = "--version" ] && { echo "2.1.336 (Claude Code)"; exit 0; }; done
echo "claude $*"
exit 0
STUB
cat > "$T/bin/codex" <<'STUB'
#!/usr/bin/env bash
case "${1:-}" in
  --version) echo "codex-cli 0.173.0"; exit 0 ;;
esac
for a in "$@"; do [ "$a" = "--version" ] && { echo "codex-cli 0.173.0"; exit 0; }; done
echo "codex $*"
exit 0
STUB
chmod +x "$T/bin/claude" "$T/bin/codex"
export PATH="$T/bin:$PATH"


# Answers a prompt the way a person would: waits for "(y/N)" in the pty's output, then types the answer.
cat > "$T/bin/answer.py" <<'PY'
import os, pty, select, sys
answer = sys.argv[1].encode() + b"\n"
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
buf, sent = b"", False
while True:
    r, _, _ = select.select([fd], [], [], 120)
    if not r:
        break
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    buf += chunk
    sys.stdout.buffer.write(chunk)
    sys.stdout.buffer.flush()
    if not sent and b"(y/N)" in buf:
        os.write(fd, answer)
        sent = True
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
PY

# --- the owner's pretend ~/.claude --------------------------------------
mkdir -p "$HOME/.claude/skills"
skill() { # name, description
  mkdir -p "$HOME/.claude/skills/$1"
  printf -- '---\nname: %s\ndescription: %s\n---\n\n# %s\n\n%s\n' "$1" "$2" "$1" "$2" > "$HOME/.claude/skills/$1/SKILL.md"
}
skill docx "Create, read and edit Word documents (.docx)."
skill paper-summarizer "Summarise a research paper into key claims, methods and limits."
skill pdf "Read, merge, split and fill PDF files."
skill xlsx "Build and edit spreadsheets with formulas and charts."
skill pptx "Create and edit slide decks."
skill brainstorming "Turn a rough idea into a design before any code is written."
skill systematic-debugging "Find the root cause of a bug before proposing a fix."
skill code-review "Review a diff for correctness bugs and rule breaks."
skill web-design-guidelines "Check a UI against accessibility and layout guidelines."
skill commit-message "Write a Conventional Commits message from a staged diff."
skill release-notes "Draft release notes from merged pull requests."

cat > "$HOME/.claude.json" <<'JSON'
{
  "mcpServers": {
    "context7": { "type": "stdio", "command": "npx", "args": ["-y", "@upstash/context7-mcp"] },
    "playwright": { "type": "stdio", "command": "npx", "args": ["@playwright/mcp@latest"] },
    "sqlite": { "type": "stdio", "command": "uvx", "args": ["mcp-server-sqlite"] },
    "filesystem": { "type": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }
  }
}
JSON

# --- helpers --------------------------------------------------------------
suit() { "$REPO/node_modules/.bin/tsx" "$REPO/src/bin.ts" "$@"; }
# A prompt redraws its line (erase line / cursor to column 1): each redraw becomes its own line, then colour codes go.
strip() { perl -pe 's/\e\[[12]?K|\e\[[01]?G/\n/g; s/\e\[[0-9;?]*[A-Za-z]//g; s/\r\n/\n/g; s/\r/\n/g' | { grep -v '^$' || true; }; }
# step <name> <answers> -- <suit args…>: runs with a pseudo-terminal so prompts work; the answers
# are typed after a short pause. Writes $T/out/<name>.txt (output) and $T/out/<name>.exit.
step() {
  local name="$1" answers="$2"; shift 3
  local code=0
  ( cd "$T/work"
    if [ -n "$answers" ]; then
      python3 -I "$T/bin/answer.py" "$answers" "$REPO/node_modules/.bin/tsx" "$REPO/src/bin.ts" "$@" > "$T/out/$name.raw" 2>&1 || code=$?
    else
      "$REPO/node_modules/.bin/tsx" "$REPO/src/bin.ts" "$@" > "$T/out/$name.raw" 2>&1 < /dev/null || code=$?
    fi
    echo "$code" > "$T/out/$name.exit" )
  strip < "$T/out/$name.raw" > "$T/out/$name.txt"
}

# --- the flow -------------------------------------------------------------
step 01-new "" -- new writing --skills docx,paper-summarizer
# `suit edit --add mcp:arxiv` needs a donor suit that already defines the server, so the one plain
# stdio server (no env, no secrets) goes straight into the suit's manifest.
YAML="$STRONGSUIT_HOME/suits/writing/suit.yaml"
cp "$YAML" "$T/out/02-suit.yaml.before"
cat >> "$YAML" <<'YML'
mcp:
  arxiv:
    command: uvx
    args: ["arxiv-mcp-server"]
YML
cp "$YAML" "$T/out/02-suit.yaml.after"
# A suit nobody has reviewed does not run: it exits 3.
step 02b-run-unreviewed "" -- run writing -- --version
step 03-review y -- review writing
step 04-run "" -- run writing -- --version
# Codex wants a login or OPENAI_API_KEY; a dummy key is enough for the stub.
OPENAI_API_KEY=stub-not-a-real-key step 05-run-codex "" -- run writing codex -- --version

# --- drift ----------------------------------------------------------------
# 1. A skill file changes after approval. A local suit approves its own file edits, so `suit run` goes on.
echo "A line added after approval." >> "$STRONGSUIT_HOME/library/skills/paper-summarizer/SKILL.md"
step 06-drift-skill-run "" -- run writing -- --version
# 2. The MCP server's definition changes after approval. That starts a process, so it needs a yes.
cp "$YAML" "$T/out/09-suit.yaml.before-drift"
sed -i.bak 's|args: \["arxiv-mcp-server"\]|args: ["arxiv-mcp-server", "--storage-path", "~/papers"]|' "$YAML"; rm -f "$YAML.bak"
cp "$YAML" "$T/out/09-suit.yaml.after-drift"
step 07-drift-blocked "" -- run writing -- --version
step 08-drift-review y -- review writing
step 09-drift-rerun "" -- run writing -- --version

echo "$T"
