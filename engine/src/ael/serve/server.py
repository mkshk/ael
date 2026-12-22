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
from typing import IO

import uvicorn

from .. import __version__
from ..ir import IR_VERSION
from ..store import open_store
from .app import build_app
from .profile import Profile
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


def make_server(app) -> uvicorn.Server:
    """uvicorn with h11 only, no websockets, no access log, no Server header, and no trust in proxy headers."""
    config = uvicorn.Config(app, interface="asgi3", http="h11", ws="none", lifespan="on", log_level="warning",
                            access_log=False, server_header=False, proxy_headers=False,
                            timeout_graceful_shutdown=5, timeout_keep_alive=5)
    return uvicorn.Server(config)


def watch_stdin(server: uvicorn.Server, stream: IO[bytes]) -> None:
    """Stop the server when stdin closes (the parent process is gone)."""
    try:
        while stream.read(65536):
            pass
    except (OSError, ValueError):
        pass
    server.should_exit = True


def run_server(*, data_dir: str, tokens: Tokens, profile_name: str = "default", host: str = "127.0.0.1",
               port: int = 0, store_url: str | None = None, manifests: list[str] | None = None,
               allow_origins: tuple[str, ...] = (), stdin: IO[bytes] | None = None,
               out: IO[str] = sys.stdout) -> None:
    profile = Profile.open(data_dir, profile_name)
    store = open_store(store_url or profile.store_url)
    try:
        sock = bind(host, port)
    except BaseException:
        store.close()
        raise
    port = sock.getsockname()[1]
    url = f"http://{'[::1]' if host == '::1' else host}:{port}"

    def ready() -> None:
        out.write(json.dumps({"event": "ready", "url": url, "port": port, "pid": os.getpid(),
                              "version": __version__, "ir_version": IR_VERSION, "profile": profile.name,
                              "profile_dir": str(profile.root)}) + "\n")
        out.flush()

    server = make_server(build_app(profile, store, tokens, manifests=manifests, allow_origins=allow_origins,
                                   on_ready=ready))
    if stdin is not None:
        threading.Thread(target=watch_stdin, args=(server, stdin), name="ael-stdin", daemon=True).start()
    try:
        server.run(sockets=[sock])
    finally:
        sock.close()
        store.close()
