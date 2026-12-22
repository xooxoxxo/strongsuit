#!/bin/sh
# A `suit` that cannot start: every command fails as it does without `node`.
[ -L "$0" ] && echo "$*" >> "$0.log"
echo "env: node: No such file or directory" >&2
exit 127
