"""Keeps one terminal open on a server.

The worker connects to the socket "s" in the terminal's folder. This program does not belong to the worker, so the
terminal goes on while the worker updates itself or loses its connection.

A connection first gets the number of old bytes (8 bytes, big-endian), those bytes, and then everything new. It sends
messages of one letter, a length (4 bytes, big-endian) and that many bytes: "i" typed text, "s" the size as two 2-byte
numbers, "k" to end the terminal.
"""

import fcntl
import os
import pty
import pwd
import select
import signal
import socket
import struct
import sys
import termios
import time

KEPT = 512 * 1024
ALONE_SECONDS = 14 * 24 * 3600
MARKS = (b"\x1b[?1049h", b"\x1b[?1049l")


class Viewer:
    def __init__(self, connection, history, position):
        self.connection = connection
        self.outgoing = struct.pack(">Q", history)
        self.position = position
        self.incoming = b""


def shell_command():
    shell = pwd.getpwuid(os.getuid()).pw_shell or ""
    if not os.access(shell, os.X_OK) or os.path.basename(shell) in ("nologin", "false"):
        shell = sys.argv[4]
    return shell


def set_size(master, columns, rows):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def main():
    folder, directory, size, _ = sys.argv[1:5]
    columns, rows = (int(part) for part in size.split("x"))
    os.umask(0o077)
    os.chdir(folder)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind("s")
    server.listen(8)
    server.setblocking(False)

    # The worker waits only for this process. From here on nobody is the parent.
    if os.fork():
        os._exit(0)
    os.setsid()
    nothing = os.open(os.devnull, os.O_RDWR)
    for stream in (0, 1, 2):
        os.dup2(nothing, stream)

    child, master = pty.fork()
    if child == 0:
        os.umask(0o022)
        for name in [name for name in os.environ if name.startswith("NOE_")]:
            del os.environ[name]
        shell = shell_command()
        os.environ.update(TERM="xterm-256color", COLORTERM="truecolor", SHELL=shell, PWD=directory)
        try:
            os.chdir(directory)
        except OSError:
            os.chdir(os.path.expanduser("~"))
        os.execv(shell, ["-" + os.path.basename(shell)])
    set_size(master, columns, rows)
    os.set_blocking(master, False)
    with open("pid", "w") as file:
        file.write(str(child))

    wake, waker = os.pipe()
    os.set_blocking(wake, False)
    os.set_blocking(waker, False)
    signal.set_wakeup_fd(waker, warn_on_full_buffer=False)
    signal.signal(signal.SIGCHLD, lambda *_: None)
    signal.signal(signal.SIGTERM, lambda *_: os.kill(-child, signal.SIGHUP))

    kept, start = bytearray(), 0
    typed = b""
    viewers = []
    alone_since = time.monotonic()
    ended = None

    def total():
        return start + len(kept)

    def read_output():
        nonlocal kept, start
        try:
            data = os.read(master, 65536)
        except BlockingIOError:
            return False
        except OSError:
            return None
        if not data:
            return None
        kept += data
        if len(kept) > 2 * KEPT:
            start += len(kept) - KEPT
            del kept[:-KEPT]
        return True

    def end():
        for number in (signal.SIGHUP, signal.SIGKILL):
            try:
                os.killpg(child, number)
                os.killpg(os.tcgetpgrp(master), number)
            except OSError:
                pass
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                try:
                    if os.waitpid(child, os.WNOHANG)[0]:
                        return
                except ChildProcessError:
                    return
                time.sleep(0.05)

    def handle(kind, body):
        nonlocal typed
        if kind == b"i":
            typed += body
        elif kind == b"s" and len(body) == 4:
            set_size(master, *struct.unpack(">HH", body))
            # A full-screen program draws itself again only when it hears about the size.
            if kept.rfind(MARKS[0]) > kept.rfind(MARKS[1]):
                try:
                    os.killpg(os.tcgetpgrp(master), signal.SIGWINCH)
                except OSError:
                    pass
        elif kind == b"k":
            return True
        return False

    stopping = False
    while not stopping:
        waiting = [v.connection for v in viewers if v.outgoing or v.position < total()]
        if typed:
            waiting.append(master)
        readable, writable, _ = select.select([server, master, wake, *(v.connection for v in viewers)], waiting, [], 60)

        if wake in readable:
            os.read(wake, 1024)
        if master in readable and read_output() is None:
            break
        if master in writable and typed:
            try:
                typed = typed[os.write(master, typed[:4096]):]
            except BlockingIOError:
                pass
            except OSError:
                break
        if server in readable:
            try:
                connection, _ = server.accept()
                connection.setblocking(False)
                viewers.append(Viewer(connection, len(kept), start))
            except OSError:
                pass
        for viewer in list(viewers):
            try:
                if viewer.connection in readable:
                    data = viewer.connection.recv(65536)
                    if not data:
                        raise ConnectionError
                    viewer.incoming += data
                    while len(viewer.incoming) >= 5:
                        length = struct.unpack(">I", viewer.incoming[1:5])[0]
                        if len(viewer.incoming) < 5 + length:
                            break
                        stopping = handle(viewer.incoming[:1], viewer.incoming[5:5 + length]) or stopping
                        viewer.incoming = viewer.incoming[5 + length:]
                if viewer.connection in writable:
                    if viewer.outgoing:
                        viewer.outgoing = viewer.outgoing[viewer.connection.send(viewer.outgoing):]
                    else:
                        # Somebody who reads too slowly misses the oldest part. The program is never held up.
                        viewer.position = max(viewer.position, start)
                        at = viewer.position - start
                        viewer.position += viewer.connection.send(bytes(kept[at:at + 65536]))
            except BlockingIOError:
                pass
            except OSError:
                viewer.connection.close()
                viewers.remove(viewer)
        if viewers:
            alone_since = time.monotonic()
        elif time.monotonic() - alone_since > ALONE_SECONDS:
            stopping = True
        try:
            if os.waitpid(child, os.WNOHANG)[0]:
                ended = True
                while read_output():
                    pass
                break
        except ChildProcessError:
            break

    if not ended:
        end()
    os.unlink("s")
    server.close()
    # Everybody who watches still gets the last lines.
    for viewer in viewers:
        try:
            viewer.connection.setblocking(True)
            viewer.connection.settimeout(2)
            viewer.connection.sendall(viewer.outgoing + bytes(kept[max(0, viewer.position - start):]))
            viewer.connection.close()
        except OSError:
            pass


main()
