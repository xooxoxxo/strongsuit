#!/bin/sh
# `suit` as it was before the core commands (before commit 8ca3599): `list` is
# the legacy listing for people, `new` is an alias of `tailor` (it writes), and
# a command it does not know prints the help on stdout with the usage exit code.
# `--json` is ignored by all of these. Run through a symlink, it logs each
# call's arguments to "<symlink>.log".
[ -L "$0" ] && echo "$*" >> "$0.log"
case "$1" in
  list)
    printf '\nSkill library (user scope)\n\n'
    printf '○ off  docx                         ~120tok\n'
    ;;
  new | tailor)
    echo "Suit '$2' saved"
    ;;
  *)
    printf '\n  Usage\n    $ suit <command> [args] [--project]\n\n'
    printf '  The closet: what you own\n'
    exit 2
    ;;
esac
