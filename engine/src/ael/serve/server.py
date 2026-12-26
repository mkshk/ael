"""Start `ael serve`: bind a loopback socket, print one ready line, serve until told to stop.

The ready line is the only thing written to stdout, as one JSON object:
    {"event": "ready", "url": "http://127.0.0.1:52817", "port": 52817, "pid": 4242, ...}
It is printed once the socket is listening, so a client may connect as soon as it reads it.
The server stops on SIGINT or SIGTERM, and, with --tokens-stdin, when stdin reaches end of file: the
desktop app keeps the pipe open, so the engine exits with the app even if the app is killed.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
from typing import IO, Callable
from urllib.parse import unquote, urlsplit

import uvicorn

from .. import __version__, redact
from ..ir import IR_VERSION
from ..store import open_store
from ..store.sql import copy_runs
from .app import build_app
from .profile import Profile, write_private
from .security import Tokens

HOSTS = ("127.0.0.1", "::1")


def bind(host: str, port: int) -> socket.socket:
    if host not in HOSTS:
        raise ValueError(f"ael serve listens on the loopback interface only ({' or '.join(HOSTS)}), not {host!r}")
    sock = socket.socket(socket.AF_INET6 if host == "::1" else socket.AF_INET, socket.SOCK_STREAM)
    if os.name == "nt":  # no other process may bind the same port
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        sock.bind((host, port))
        sock.listen(128)
    except OSError:
        sock.close()
        raise
    return sock


class Server(uvicorn.Server):
    """uvicorn that first ends the app's endless streams when it stops (`on_stop`), however the stop came:
    stdin closed, SIGTERM or Ctrl+C. Otherwise it would wait out its graceful timeout for each restart."""

    on_stop: tuple[Callable[[], None], ...] = ()

    async def shutdown(self, sockets=None) -> None:
        for hook in self.on_stop:
            hook()
        await super().shutdown(sockets)


def make_server(app) -> Server:
    """uvicorn with h11 only, no websockets, no access log, no Server header, and no trust in proxy headers."""
    config = uvicorn.Config(app, interface="asgi3", http="h11", ws="none", lifespan="on", log_level="warning",
                            access_log=False, server_header=False, proxy_headers=False,
                            timeout_graceful_shutdown=5, timeout_keep_alive=5)
    server = Server(config)
    server.on_stop = tuple(getattr(app, "on_stop", ()))
    return server


def watch_stdin(server: uvicorn.Server, stream: IO[bytes]) -> None:
    """Stop the server when stdin closes (the parent process is gone)."""
    try:
        while stream.read(65536):
            pass
    except (OSError, ValueError):
        pass
    server.should_exit = True


IMPORTED_MARKER = "runs.sqlite3.copied"


def import_profile_runs(profile: Profile, store, err: IO[str] = sys.stderr) -> dict[str, int] | None:
    """When a profile uses another run store (the desktop app's Postgres), copy the runs of its
    runs.sqlite3 into it, so none disappear from the app. The file stays as it was, as a backup;
    a marker next to it records the copy. The copy runs again only if the file changed since:
    for instance when the app fell back to SQLite for a session because Postgres would not
    start. Runs the store already has are left alone, so copying twice changes nothing."""
    sqlite_file = profile.root / "runs.sqlite3"
    marker = profile.root / IMPORTED_MARKER
    if not sqlite_file.exists():
        return None
    if marker.exists():
        changed = max(f.stat().st_mtime_ns for f in (sqlite_file, sqlite_file.with_name(sqlite_file.name + "-wal"))
                      if f.exists())
        if changed <= marker.stat().st_mtime_ns:
            return None
    source = open_store(profile.store_url)
    try:
        copied = copy_runs(source, store)
    finally:
        source.close()
    write_private(marker, json.dumps({"copied": copied, "from": str(sqlite_file)}) + "\n")
    if copied["runs"]:
        err.write(f"ael serve: copied {copied['runs']} runs from {sqlite_file} into the configured store\n")
        err.flush()
    return copied


def open_profile_memory(store_url: str, err: IO[str] = sys.stderr):
    """(index, None), or (None, why) for the memory index next to the run store. Without it the engine still
    serves: only vector.index, vector.search, agent memory and the Memory screen are unavailable, and say why."""
    from ..memory import MemoryError_, memory_url, open_memory

    try:
        return open_memory(memory_url(store_url)), None
    except (MemoryError_, OSError) as exc:
        err.write(f"ael serve: the memory index is not available: {exc}\n")
        err.flush()
        return None, str(exc)


def run_server(*, data_dir: str, tokens: Tokens, profile_name: str = "default", host: str = "127.0.0.1",
               port: int = 0, store_url: str | None = None, manifests: list[str] | None = None,
               allow_origins: tuple[str, ...] = (), stdin: IO[bytes] | None = None,
               out: IO[str] = sys.stdout) -> None:
    # the tokens and the store's password are masked in the log and the run store (ael.redact)
    for token in (tokens.app, tokens.editor, tokens.presence):
        redact.register(token)
    password = urlsplit(store_url).password if store_url else None
    if password:
        redact.register(password)
        redact.register(unquote(password))
    redact.install_log_masking()
    profile = Profile.open(data_dir, profile_name)
    store = open_store(store_url or profile.store_url)
    memory = memory_error = None
    try:
        if store_url and store_url != profile.store_url:
            import_profile_runs(profile, store)
        memory, memory_error = open_profile_memory(store_url or profile.store_url)
        sock = bind(host, port)
    except BaseException:
        store.close()
        if memory is not None:
            memory.close()
        raise
    port = sock.getsockname()[1]
    url = f"http://{'[::1]' if host == '::1' else host}:{port}"

    def ready() -> None:
        out.write(json.dumps({"event": "ready", "url": url, "port": port, "pid": os.getpid(),
                              "version": __version__, "ir_version": IR_VERSION, "profile": profile.name,
                              "profile_dir": str(profile.root)}) + "\n")
        out.flush()

    server = make_server(build_app(profile, store, tokens, manifests=manifests, allow_origins=allow_origins,
                                   on_ready=ready, memory=memory, memory_error=memory_error))
    if stdin is not None:
        threading.Thread(target=watch_stdin, args=(server, stdin), name="ael-stdin", daemon=True).start()
    try:
        server.run(sockets=[sock])
    finally:
        sock.close()
        store.close()
        if memory is not None:
            memory.close()
