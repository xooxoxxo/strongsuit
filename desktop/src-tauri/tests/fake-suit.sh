#!/bin/sh
# Stands in for a current `suit` in the tests in src/suit.rs. Run through a
# symlink, it logs each call's arguments to "<symlink>.log".
[ -L "$0" ] && echo "$*" >> "$0.log"
case "$1" in
  library)
    echo '{"items":[],"mcp":[]}'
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
