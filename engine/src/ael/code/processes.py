"""Long-running commands of the coding agent: dev servers and watchers (`process.start`, decision D9).

A process is started the way `terminal.run` runs a command (ael.terminal: the person's login shell or a
container, a clean environment, no input), after the same approval, but it keeps running after the call
returns. The engine keeps at most MAX_LIVE of them; each remembers the last LOG_LINES lines of its output and
the local addresses it printed (`http://localhost:5173/`), which is how a preview finds it.

Processes belong to the engine, not to one run: a dev server a task started keeps serving its preview after the
task ends, until the person or a later task stops it, or the engine stops (each is stopped then). A task may
stop, list and read only the processes whose folder it may run commands in.
"""
from __future__ import annotations

import atexit
import collections
import re
import secrets
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field

from .. import redact, terminal

MAX_LIVE = 8
LOG_LINES = 2000
LINE_CHARS = 2000
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
URL = re.compile(r"https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{2,5})[^\s'\"<>)]*")


@dataclass
class Process:
    id: str
    command: str
    cwd: str
    run_id: str
    where: str
    proc: subprocess.Popen
    prepared: terminal.Prepared
    started: float = field(default_factory=time.time)
    lines: collections.deque = field(default_factory=lambda: collections.deque(maxlen=LOG_LINES))
    total_lines: int = 0
    urls: list[str] = field(default_factory=list)
    exit_code: int | None = None
    stopped_by: str | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)
    changed: threading.Condition = field(default_factory=threading.Condition)

    @property
    def running(self) -> bool:
        return self.exit_code is None

    def to_dict(self, tail: int = 0) -> dict:
        with self.lock:
            out = {"id": self.id, "command": self.command, "cwd": self.cwd, "run_id": self.run_id,
                   "where": self.where, "pid": self.proc.pid, "status": "running" if self.running else "exited",
                   "exit_code": self.exit_code, "urls": list(self.urls),
                   "ports": sorted({int(URL.match(u).group(1)) for u in self.urls if URL.match(u)}),
                   "started": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self.started)),
                   "lines": self.total_lines}
            if self.stopped_by:
                out["stopped_by"] = self.stopped_by
            if tail:
                out["output"] = "\n".join(list(self.lines)[-tail:])
        return out


class Processes:
    def __init__(self):
        self.items: dict[str, Process] = {}
        self.lock = threading.Lock()
        self.listeners: list = []

    def live(self) -> list[Process]:
        return [p for p in self.items.values() if p.running]

    def start(self, command: str, cwd: str, run_id: str, prepared: terminal.Prepared) -> Process:
        with self.lock:
            if len(self.live()) >= MAX_LIVE:
                raise RuntimeError(f"{MAX_LIVE} processes are already running: stop one first (process.stop)")
            proc = terminal.start(prepared)
            p = Process("p" + secrets.token_hex(4), command, cwd, run_id, prepared.where, proc, prepared)
            self.items[p.id] = p
        threading.Thread(target=self._read, args=(p,), daemon=True, name=f"ael-process-{p.id}").start()
        self._notify(p)
        return p

    def _read(self, p: Process) -> None:
        assert p.proc.stdout is not None
        buf = ""
        try:
            for chunk in iter(lambda: p.proc.stdout.read1(65536) if hasattr(p.proc.stdout, "read1")
                              else p.proc.stdout.read(4096), b""):
                buf += chunk.decode("utf-8", "replace")
                *done, buf = re.split(r"\r?\n|\r", buf)
                self._lines(p, done)
        except (OSError, ValueError):
            pass
        if buf:
            self._lines(p, [buf])
        code = p.proc.wait()
        with p.lock:
            p.exit_code = code
        with p.changed:
            p.changed.notify_all()
        self._notify(p)

    def _lines(self, p: Process, lines: list[str]) -> None:
        if not lines:
            return
        new_url = False
        with p.lock:
            for line in lines:
                line = redact.text(ANSI.sub("", line)[:LINE_CHARS])  # a saved key it was given is never shown
                p.lines.append(line)
                p.total_lines += 1
                for m in URL.finditer(line):
                    url = m.group(0).replace("0.0.0.0", "localhost").replace("[::]", "localhost").rstrip(".,;")
                    if url not in p.urls and len(p.urls) < 10:
                        p.urls.append(url)
                        new_url = True
        with p.changed:
            p.changed.notify_all()
        if new_url:
            self._notify(p)

    def wait_ready(self, p: Process, seconds: float, port: int | None = None) -> None:
        """Waits until the process prints a local address (or `port` accepts connections), exits, or `seconds`
        pass."""
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if not p.running:
                return
            if port is not None:
                if _open(port):
                    return
            elif p.urls:
                return
            with p.changed:
                p.changed.wait(timeout=min(0.25, max(0.0, deadline - time.monotonic())))

    def stop(self, pid: str, by: str) -> Process:
        p = self.items.get(pid)
        if p is None:
            raise KeyError(pid)
        if p.running:
            with p.lock:
                p.stopped_by = by
            terminal.kill_tree(p.proc, p.prepared, sys.platform)
            try:
                code = p.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                code = None
            if code is not None:  # recorded here too: the reader may still be draining the output
                with p.lock:
                    if p.exit_code is None:
                        p.exit_code = code
                with p.changed:
                    p.changed.notify_all()
                self._notify(p)
        return p

    def stop_all(self) -> None:
        for p in list(self.items.values()):
            if p.running:
                try:
                    self.stop(p.id, "engine")
                except Exception:  # noqa: BLE001 (shutting down: stop the others still)
                    pass

    def subscribe(self, fn) -> None:
        self.listeners.append(fn)

    def _notify(self, p: Process) -> None:
        for fn in list(self.listeners):
            try:
                fn(p.to_dict())
            except Exception:  # noqa: BLE001 (a listener's failure is not the process's)
                pass


def _open(port: int) -> bool:
    import socket

    for host in ("127.0.0.1", "::1"):
        try:
            with socket.create_connection((host, port), timeout=0.3):
                return True
        except OSError:
            continue
    return False


PROCESSES = Processes()
atexit.register(PROCESSES.stop_all)
