"""Starts `codex <args>` in a pseudo-terminal for a few seconds and prints what the screen said.

Used by test/core/adapters/codex-real.test.ts (the real-Codex check) to see what
Codex's TUI shows at startup. It answers the terminal queries Codex waits for
(cursor position, colours, device attributes) and never types anything: a key
press could accept a prompt such as "Update now".

usage: python3 -I drive-tui.py <cwd> <seconds> <codex args...>   (CODEX_HOME is the caller's)
"""
import fcntl
import os
import pty
import re
import select
import struct
import sys
import termios
import time

cwd, seconds, *args = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvp("codex", ["codex", *args])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))


def answer(chunk: bytes) -> None:
    if b"\x1b[6n" in chunk:
        os.write(fd, b"\x1b[1;1R")
    if b"\x1b]10;?" in chunk:
        os.write(fd, b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\")
    if b"\x1b]11;?" in chunk:
        os.write(fd, b"\x1b]11;rgb:0000/0000/0000\x1b\\")
    if re.search(rb"\x1b\[0?c", chunk):
        os.write(fd, b"\x1b[?62;c")
    if b"\x1b[?u" in chunk:
        os.write(fd, b"\x1b[?0u")


screen = b""
end = time.time() + float(seconds)
while time.time() < end:
    ready, _, _ = select.select([fd], [], [], 0.3)
    if not ready:
        continue
    try:
        chunk = os.read(fd, 65536)
    except OSError:
        break
    if not chunk:
        break
    screen += chunk
    answer(chunk)
try:
    os.kill(pid, 9)
    os.waitpid(pid, 0)
except OSError:
    pass
text = re.sub(rb"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\", b" ", screen).decode("utf8", "replace")
print(re.sub(r"\s+", " ", re.sub(r"[⠀-⣿]", "", text)))
