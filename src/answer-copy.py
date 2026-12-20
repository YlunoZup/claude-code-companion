#!/usr/bin/env python3
"""answer-copy.py: start Claude Code in a terminal of our own and answer, for
the person, the two questions it asks when /swap moves a conversation to
another Claude account.

Claude Code remembers which account a conversation belongs to. Reopened under
another one, it asks "This session belongs to another account", where the
answer that carries on is "Copy to <account> and continue", and then "Copy
this session to <account>?", answered "Continue". The person asked ccc to
give those answers itself, so a swap needs no hand on the keyboard.

Everything passes through untouched: keys in, the screen out, the window
size. The answers are the only keys this sends, and Enter only ever lands on
the option it has just seen highlighted, by that option's full wording, after
the screen has stopped moving. A screen it does not recognise is left exactly
as it is, for the person; so is a question that does not take keys in time,
and a key the person presses while it is answering hands the question back to
them. Claude Code's exit status is this script's.

Usage: answer-copy.py -- <command> [args...]

POSIX only, standard library only. CCC_ANSWER_WATCH_MS (how long to look for
the first question) and CCC_ANSWER_STEP_MS (the pause between key presses)
shorten the timing for tests.
"""

import errno
import fcntl
import os
import pty
import re
import select
import signal
import sys
import termios
import time
import tty

DOWN = b"\x1b[B"
ENTER = b"\r"

# Escape sequences: CSI (colours, cursor moves), OSC (titles, links), charset
# picks and the short ESC ones. What is left is the text a person would read.
ANSI = re.compile(
    rb"\x1b\[[0-9;?<>=!]*[ -/]*[@-~]"
    rb"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
    rb"|\x1b[()*+][0-9A-Za-z]"
    rb"|\x1b[=>78DEHMNOPZc\\]"
)

# Claude Code draws in pieces, and the pieces lose their spaces once the
# cursor moves are gone, so every pattern allows for missing whitespace.
OWNER = re.compile(r"belongs\s*to\s*another\s*account")
# The second question's own words come through in pieces ("Copythi session",
# "conversatio inanew") as Claude Code redraws only what changed; "Go Back",
# one of its two options, comes through whole and is in no other question.
CONFIRM = re.compile(r"Go\s*Back|Copy\s*this\s*session\s*to|Continuing\s*this\s*conversation")
COPIED = re.compile(r"Copied\s*to\s*\S+?\s*\.?\s*The\s*original\s*stays")
# Another of Claude Code's questions on screen, such as whether to trust the
# folder: those are the person's to answer, and the one about copying can come
# after them, so the watch goes on for as long as one is up.
OTHER_QUESTION = re.compile(r"enter\s*to\s*confirm", re.I)

# Which option of each question is highlighted, told by the option's own full
# wording after the pointer, so a line of the conversation that begins the
# same way cannot pass for one. The one drawn last is the one highlighted.
OPTIONS = {
    "owner": [
        ("Exit", re.compile(r"❯\s*Exit\s*Claude\s*Code")),
        ("Change", re.compile(r"❯\s*Change\s*login")),
        ("Copy", re.compile(r"❯\s*Copy\s*to\s*\S+?\s*and\s*continue")),
    ],
    "confirm": [
        ("Continue", re.compile(r"❯\s*Continue(?!\w)")),
        ("Go Back", re.compile(r"❯\s*Go\s*Back")),
    ],
}
WANT = {"owner": "Copy", "confirm": "Continue"}

# What a terminal sends back without the person touching a key: answers to
# Claude Code's queries (device attributes, cursor position, keyboard
# protocol), focus in and out, OSC and DCS replies. Anything else is them.
TERMINAL_REPLY = re.compile(
    rb"^(?:\x1b\[[?>=]?[0-9;:]*[cRnuty]|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$"
)

# How long the highlight has to stay put before Enter: a key Claude Code had
# not drawn yet could otherwise move it after it was read.
SETTLE_S = 0.6
# Each question gets this long to be answered, then it is the person's.
QUESTION_S = 30
# How long the watch for the first question goes on past another question.
OTHER_QUESTION_S = 300
MAX_PRESSES = 12
MAX_ENTERS = 4


def millis(name, default):
    try:
        value = int(os.environ.get(name, ""))
        return value if value > 0 else default
    except ValueError:
        return default


DEBUG = os.environ.get("CCC_ANSWER_DEBUG")


def debug(line):
    if DEBUG:
        with open(DEBUG, "a") as f:
            f.write(f"{time.monotonic():.2f} {line}\n")


def plain(data):
    return ANSI.sub(b"", data).decode("utf-8", "replace")


def is_person(data):
    return not TERMINAL_REPLY.match(data)


class Answerer:
    """Decides which keys to send from what Claude Code has drawn so far.

    feed() takes each piece of output and tick() is called often; both return
    the bytes to send, usually none. Nothing here touches a terminal, so it
    can be driven on its own.
    """

    def __init__(self, now, watch_s, step_s):
        # watch: looking for the first question. owner, confirm: answering one.
        # owner-sent, confirm-sent: Enter pressed, waiting to see it was heard.
        self.state = "watch"
        self.deadline = now + watch_s
        self.step = step_s
        self.retry = max(2 * step_s, 0.5)
        self.text = ""  # drawn since the current question appeared
        self.highlight = None
        self.drawn_at = -1e9  # when the highlight was last drawn
        self.pressed_at = -1e9
        self.drawn_since_press = 0  # characters drawn since the last key sent
        self.presses = 0
        self.enters = 0
        self.outcome = None

    def stop(self, outcome):
        debug(f"stop: {outcome}")
        self.state = "done"
        if self.outcome is None:
            self.outcome = outcome

    def person_typed(self):
        if self.state != "watch" and self.state != "done":
            self.stop("handed back")

    def begin(self, state, now):
        debug(f"question: {state}")
        self.state = state
        self.deadline = now + QUESTION_S
        self.presses = 0
        self.enters = 0
        self.highlight = None
        self.read_highlight(len(self.text), now)

    def sent(self, state, now):
        """Enter is pressed: wait for what it leads to, keeping the question's text."""
        debug(f"enter on {self.highlight}")
        self.state = state
        self.pressed_at = now
        self.drawn_since_press = 0
        self.enters += 1
        return ENTER

    def question(self):
        return self.state[: -len("-sent")] if self.state.endswith("-sent") else self.state

    def read_highlight(self, fresh, now):
        """The option drawn last, if it was drawn in the last `fresh` characters."""
        window = self.text[-(fresh + 600):]
        start = len(self.text) - len(window)
        last = None
        for name, pattern in OPTIONS.get(self.question(), []):
            for match in pattern.finditer(window):
                if last is None or match.end() > last[1]:
                    last = (name, match.end())
        if last and start + last[1] > len(self.text) - fresh:
            self.highlight = last[0]
            self.drawn_at = now

    def feed(self, text, now):
        if self.state == "done" or not text:
            return self.tick(now)
        self.text = (self.text + text)[-12000:]
        self.drawn_since_press += len(text.strip())
        if self.state == "watch":
            found = OWNER.search(self.text)
            if found:
                self.text = self.text[found.start():]
                self.begin("owner", now)
            elif OTHER_QUESTION.search(text):
                self.deadline = max(self.deadline, now + OTHER_QUESTION_S)
        elif self.state == "owner-sent" and CONFIRM.search(self.text):
            self.text = self.text[CONFIRM.search(self.text).start():]
            self.begin("confirm", now)
        elif self.state in ("confirm", "confirm-sent") and COPIED.search(self.text):
            self.stop("answered")
        elif self.state == "confirm-sent" and OWNER.search(text):
            self.stop("left for the person")  # back at the first question: not ours to go round again
        else:
            self.read_highlight(len(text), now)
        return self.tick(now)

    def tick(self, now):
        if self.state == "done":
            return b""
        if now > self.deadline:
            self.stop("nothing to answer" if self.state == "watch" else "left for the person")
            return b""
        if self.state == "watch":
            return b""
        question = self.question()

        if self.state.endswith("-sent"):
            # Pressed, and nothing has come of it yet. A question that was not
            # listening drops the key and draws nothing, so Enter again; but
            # once anything at all was drawn, Enter may have been heard and the
            # next question be on its way, so wait to read it, never press blind.
            if now - self.pressed_at >= self.retry and self.drawn_since_press == 0 and self.highlight == WANT[question]:
                if self.enters >= MAX_ENTERS:
                    self.stop("left for the person")
                    return b""
                return self.sent(self.state, now)
            return b""

        if now - self.pressed_at < self.step:
            return b""
        if self.highlight == WANT[question]:
            if now - self.drawn_at < SETTLE_S:
                return b""  # still moving: look again shortly
            return self.sent(question + "-sent", now)

        if self.presses >= MAX_PRESSES:
            self.stop("left for the person")
            return b""
        # Not there yet, or the question is not listening yet, which drops the
        # key: one step down, judged by what is drawn after it.
        self.presses += 1
        self.pressed_at = now
        self.drawn_since_press = 0
        debug(f"down #{self.presses} (highlight {self.highlight})")
        return DOWN


def main(argv):
    if argv[:1] == ["--"]:
        argv = argv[1:]
    if not argv:
        sys.stderr.write("usage: answer-copy.py -- <command> [args...]\n")
        return 2

    stdin_fd, stdout_fd = sys.stdin.fileno(), sys.stdout.fileno()
    interactive = os.isatty(stdin_fd)

    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(argv[0], argv)
        except OSError as err:
            os.write(2, f"answer-copy: cannot start {argv[0]}: {err.strerror}\n".encode())
            os._exit(127)

    def sync_size(*_):
        # Setting the size on our side tells Claude Code, as a terminal would.
        if interactive:
            try:
                size = fcntl.ioctl(stdin_fd, termios.TIOCGWINSZ, b"\0" * 8)
                fcntl.ioctl(master, termios.TIOCSWINSZ, size)
            except OSError:
                pass

    def forward(signum, _frame):
        try:
            os.kill(pid, signum)
        except ProcessLookupError:
            pass

    sync_size()
    signal.signal(signal.SIGWINCH, sync_size)
    for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGQUIT):
        signal.signal(signum, forward)

    saved = termios.tcgetattr(stdin_fd) if interactive else None
    if interactive:
        tty.setraw(stdin_fd)

    answerer = Answerer(
        time.monotonic(),
        millis("CCC_ANSWER_WATCH_MS", 60000) / 1000,
        millis("CCC_ANSWER_STEP_MS", 1000) / 1000,
    )
    reading_stdin = True
    try:
        while True:
            fds = [master] + ([stdin_fd] if reading_stdin else [])
            try:
                ready, _, _ = select.select(fds, [], [], 0.1)
            except InterruptedError:
                continue
            if master in ready:
                try:
                    data = os.read(master, 65536)
                except OSError as err:
                    if err.errno in (errno.EIO, errno.EBADF):
                        break  # Claude Code has gone, and its terminal with it
                    raise
                if not data:
                    break
                os.write(stdout_fd, data)
                keys = answerer.feed(plain(data), time.monotonic())
                if keys:
                    os.write(master, keys)
            if reading_stdin and stdin_fd in ready:
                data = os.read(stdin_fd, 65536)
                if not data:
                    reading_stdin = False
                else:
                    if is_person(data):
                        answerer.person_typed()
                    os.write(master, data)
            keys = answerer.tick(time.monotonic())
            if keys:
                os.write(master, keys)
    finally:
        if saved is not None:
            termios.tcsetattr(stdin_fd, termios.TCSAFLUSH, saved)

    _, status = os.waitpid(pid, 0)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return os.WEXITSTATUS(status)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
