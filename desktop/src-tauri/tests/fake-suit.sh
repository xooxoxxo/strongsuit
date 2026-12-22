#!/bin/sh
# Stands in for `suit` in the tests in src/suit.rs. It behaves like a CLI from
# before `suit library` existed, so `library` is an unknown command.
case "$1" in
  list)
    if [ "$2" = "--show-path" ]; then
      printf '{"path":"%s"}\n' "$PATH"
    else
      echo '{"suits":[{"name":"coding"}]}'
    fi
    ;;
  rename)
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
    exit 1
    ;;
esac
