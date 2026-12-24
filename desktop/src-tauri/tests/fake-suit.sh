#!/bin/sh
# Stands in for a current `suit` in the tests in src/suit.rs. Run through a
# symlink, it logs each call's arguments to "<symlink>.log".
[ -L "$0" ] && echo "$*" >> "$0.log"

# Answers with what arrived on stdin, newlines as spaces.
echo_stdin() {
  printf '{"state":"ok","stdin":"%s"}\n' "$(tr '\n' ' ')"
}
case "$1" in
  library)
    case "$2" in
      remove) echo '{"state":"ok"}' ;;
      *) echo '{"items":[],"mcp":[]}' ;;
    esac
    ;;
  note)
    case "$2" in
      skills:ignores) echo '{"state":"ok"}' ;;
      *) echo_stdin ;;
    esac
    ;;
  describe) echo_stdin ;;
  review)
    case "$2 $3" in
      "changed --answer") echo '{"state":"changed","message":"plan again"}'; exit 1 ;;
      "refused --answer") echo '{"state":"refused","refused":["mcp:a"]}'; exit 3 ;;
      "broken --answer") echo '{"state":"error","message":"nope"}'; exit 1 ;;
      *" --answer") echo_stdin ;;
      # A job that does not end by itself; "stubborn" also ignores SIGTERM.
      # Each leaves a grandchild, whose id is logged to "<symlink>.pid".
      "hang --plan" | "stubborn --plan")
        [ "$2" = stubborn ] && trap '' TERM
        sleep 30 &
        echo $! > "$0.pid"
        wait
        ;;
      "bad --plan") echo '{"state":"error","message":"no suit"}'; exit 1 ;;
      *) echo '{"state":"ok","plan":[]}' ;;
    esac
    ;;
  usage)
    echo 'progress 1 3' >&2
    echo 'something else' >&2
    echo 'progress 3 3' >&2
    echo '{"state":"ok","items":[]}'
    ;;
  list)
    case "$2" in
      --show-path) printf '{"path":"%s"}\n' "$PATH" ;;
      # Not `exec`: the sleeping grandchild keeps the pipes open after a kill.
      --hang) sleep 3; echo '{}' ;;
      # More than a pipe holds, on both streams.
      --big)
        printf '{"big":"'
        head -c 300000 /dev/zero | tr '\0' a
        printf '"}\n'
        head -c 300000 /dev/zero | tr '\0' b >&2
        ;;
      --session) printf '{"session":"%s"}\n' "${STRONGSUIT_SESSION_ID-unset}" ;;
      *) echo '{"suits":[{"name":"coding"}]}' ;;
    esac
    ;;
  new | rename)
    printf '{"state":"ok","args":"%s"}\n' "$*"
    ;;
  delete)
    echo '{"state":"error","message":"no suit named '\''missing'\''"}'
    echo 'no suit named missing' >&2
    exit 1
    ;;
  edit)
    echo "env: node: No such file or directory" >&2
    exit 127
    ;;
  *)
    echo "unknown command '$1'; see 'suit --help'" >&2
    exit 2
    ;;
esac
