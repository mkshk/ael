"""Running a `server` module (ComfyUI): started when a call needs it, stopped when idle.

- It listens on 127.0.0.1 only, on a port picked at start. ComfyUI has no token or password option, so the
  engine is its client by convention only: it runs only while it is used (`runtime.idle_stop_s` after the last
  call), and the decision record (docs/decisions/0016) explains why that is accepted for now.
- `runtime.args` may name `{port}`, `{work}` (the module's working folder: inputs, outputs, its database),
  `{models}` (the models folder) and `{home}` (the version folder).
- The engine waits for `runtime.health` to answer 200 (at most `runtime.ready_timeout_s`); if the process ends
  first, the last lines of its log say why. Output goes to `<data>/modules/<id>/logs/server.log`, overwritten
  at each start.
- One server per module. `stop_all()` runs when the engine exits.
"""
from __future__ import annotations

import atexit
import contextlib
import json
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .jobs import ModuleFailed, kill_tree, module_env, popen_kwargs

CHECK_EVERY_S = 0.5
IDLE_TICK_S = 5.0


@dataclass
class Server:
    module_id: str
    process: subprocess.Popen
    port: int
    log: Path
    idle_stop_s: int
    started: float = field(default_factory=time.monotonic)
    last_used: float = field(default_factory=time.monotonic)
    active: int = 0

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def alive(self) -> bool:
        return self.process.poll() is None


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def log_tail(path: Path, lines: int = 8) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return " | ".join(line.strip() for line in text.strip().splitlines()[-lines:] if line.strip())


class Pool:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._starting: dict[str, threading.Lock] = {}
        self.servers: dict[str, Server] = {}
        self._reaper: threading.Thread | None = None

    def _start(self, module: Any) -> Server:
        runtime = module.manifest.runtime
        base = module.home.parent
        work = base / "work"
        logs = base / "logs"
        for d in (work, logs, module.models_dir):
            d.mkdir(parents=True, exist_ok=True)
        port = free_port()
        values = {"port": str(port), "work": str(work), "models": str(module.models_dir), "home": str(module.home)}
        args = [a.format(**values) for a in runtime["args"]]
        entry = module.home / runtime["entry"]
        if not entry.is_file():
            raise ModuleFailed(f"the {module.manifest.name} module is damaged ({runtime['entry']} is missing): "
                               "install it again", "ModuleUnavailable")
        log = logs / "server.log"
        with open(log, "wb") as out:
            try:
                process = subprocess.Popen([str(module.python), "-s", str(entry), *args], cwd=str(entry.parent),
                                           stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                                           env=module_env({"AEL_MODULE_HOME": str(module.home)}), **popen_kwargs())
            except OSError as exc:
                raise ModuleFailed(f"could not start the {module.manifest.name} module: {exc}",
                                   "ModuleUnavailable") from None
        server = Server(module.id, process, port, log, int(runtime["idle_stop_s"]))
        deadline = time.monotonic() + int(runtime["ready_timeout_s"])
        while True:
            if not server.alive():
                raise ModuleFailed(f"the {module.manifest.name} module stopped while starting (exit code "
                                   f"{process.returncode}): {log_tail(log)}", "ModuleUnavailable")
            try:
                with urllib.request.urlopen(server.url + runtime["health"], timeout=2) as response:
                    if response.status == 200:
                        break
            except (OSError, urllib.error.HTTPError):
                pass
            if time.monotonic() > deadline:
                kill_tree(process.pid)
                raise ModuleFailed(f"the {module.manifest.name} module did not start within "
                                   f"{runtime['ready_timeout_s']} s: {log_tail(log)}", "ModuleUnavailable")
            time.sleep(CHECK_EVERY_S)
        return server

    def ensure(self, module: Any) -> Server:
        """The running server of `module`, started if need be (blocking: call it from a thread)."""
        with self._lock:
            gate = self._starting.setdefault(module.id, threading.Lock())
        with gate:
            with self._lock:
                server = self.servers.get(module.id)
            if server is not None and server.alive():
                return server
            server = self._start(module)
            with self._lock:
                self.servers[module.id] = server
                if self._reaper is None:
                    self._reaper = threading.Thread(target=self._reap, name="ael-module-reaper", daemon=True)
                    self._reaper.start()
            return server

    @contextlib.contextmanager
    def using(self, server: Server):
        with self._lock:
            server.active += 1
        try:
            yield server
        finally:
            with self._lock:
                server.active -= 1
                server.last_used = time.monotonic()

    def _reap(self) -> None:
        while True:
            time.sleep(IDLE_TICK_S)
            now = time.monotonic()
            with self._lock:
                idle = [s for s in self.servers.values()
                        if not s.active and (not s.alive() or now - s.last_used > s.idle_stop_s)]
                for s in idle:
                    self.servers.pop(s.module_id, None)
            for s in idle:
                if s.alive():
                    kill_tree(s.process.pid)

    def stop(self, module_id: str) -> bool:
        with self._lock:
            server = self.servers.pop(module_id, None)
        if server is None:
            return False
        if server.alive():
            kill_tree(server.process.pid)
            try:
                server.process.wait(10)
            except subprocess.TimeoutExpired:
                pass
        return True

    def stop_all(self) -> None:
        for module_id in list(self.servers):
            self.stop(module_id)

    def free_gpu(self) -> None:
        """Ask every idle ComfyUI server to free the models it holds (before a model call needs the GPU)."""
        with self._lock:
            idle = [s for s in self.servers.values() if s.alive() and not s.active]
        for s in idle:
            body = json.dumps({"unload_models": True, "free_memory": True}).encode()
            request = urllib.request.Request(s.url + "/api/free", data=body, method="POST",
                                             headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(request, timeout=10) as response:
                    response.read()
            except OSError:
                pass

    def status(self) -> dict:
        with self._lock:
            return {mid: {"port": s.port, "alive": s.alive(), "active": s.active,
                          "idle_s": round(time.monotonic() - s.last_used)} for mid, s in self.servers.items()}


POOL = Pool()
atexit.register(POOL.stop_all)


def _free_hook() -> None:
    POOL.free_gpu()


def install_hooks() -> None:
    from .gpu import ARBITER

    if _free_hook not in ARBITER.free_hooks:
        ARBITER.free_hooks.append(_free_hook)


install_hooks()
