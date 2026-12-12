"""Runs a command in a pseudo-terminal and types into it, for tests of the terminal chat.

    python3 -I pty_drive.py <steps.json> -- <command...>

steps.json is a list of [wait_for, keys]: wait until the screen output so far contains wait_for (after escape codes
are removed), then type keys one character at a time, as a person would. When the steps are done it waits for the
command to exit. Prints JSON: {"exit": code or null, "signal": number or null, "output": the plain text seen}.
"""
import json
import os
import pty
import re
import select
import sys
import time

ANSI = re.compile(r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-_]")
STEP_TIMEOUT = 60.0
EXIT_TIMEOUT = 60.0


def plain(raw: bytes) -> str:
    return ANSI.sub("", raw.decode("utf-8", "replace"))


def main() -> None:
    steps = json.load(open(sys.argv[1]))
    cmd = sys.argv[sys.argv.index("--") + 1:]
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.execvp(cmd[0], cmd)
    raw = b""

    def pump(seconds: float) -> bool:
        nonlocal raw
        ready, _, _ = select.select([fd], [], [], seconds)
        if not ready:
            return True
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        raw += chunk
        return True

    alive = True
    for wait_for, keys in steps:
        deadline = time.time() + STEP_TIMEOUT
        while alive and wait_for not in plain(raw) and time.time() < deadline:
            alive = pump(0.2)
        if wait_for not in plain(raw):
            break
        time.sleep(0.3)
        # Terminals send arrow keys as one escape sequence. Drain output while
        # typing so a live menu repaint cannot fill the PTY and stall input.
        for k in re.findall(r"\x1b\[(?:[ABCD]|<[\d;]+[Mm])|.", keys, re.DOTALL):
            os.write(fd, k.encode())
            pump(0.01)
            time.sleep(0.04)
    deadline = time.time() + EXIT_TIMEOUT
    while alive and time.time() < deadline:
        alive = pump(0.2)
    status = None
    for _ in range(50):
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            break
        time.sleep(0.1)
    else:
        os.kill(pid, 9)
        _, status = os.waitpid(pid, 0)
    print(json.dumps({
        "exit": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
        "signal": os.WTERMSIG(status) if os.WIFSIGNALED(status) else None,
        "output": plain(raw),
    }))


if __name__ == "__main__":
    main()
