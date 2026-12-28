"""`/v1/processes` through `ael serve`: the tasks' dev servers, listed, read and stopped by the app; stopped with
a cancelled run, and when the engine stops."""
from __future__ import annotations

import os
import sys
import threading
import time

import pytest

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from ael import terminal  # noqa: E402
from ael.code.processes import PROCESSES  # noqa: E402
from ael.serve import Profile, Tokens, build_app  # noqa: E402
from ael.serve.server import bind, make_server  # noqa: E402
from ael.store import open_store  # noqa: E402
from test_serve import Client, serve  # noqa: E402,F401  (serve is a fixture)

SLEEPER = "import time\nprint('up at http://127.0.0.1:4173/', flush=True)\ntime.sleep(120)\n"


@pytest.fixture
def started(tmp_path):
    (tmp_path / "sleeper.py").write_text(SLEEPER)
    made = []

    def start(run_id="run-1"):
        command = f'"{sys.executable}" sleeper.py'
        prepared = terminal.prepare(command, str(tmp_path), os.environ, terminal.runtime_path(None), None)
        p = PROCESSES.start(command, str(tmp_path), run_id, prepared)
        PROCESSES.wait_ready(p, 20)
        made.append(p)
        return p

    yield start
    for p in made:
        if p.running:
            PROCESSES.stop(p.id, "test")


def test_the_app_lists_reads_and_stops_processes(serve, started):
    client = serve()
    p = started("run-1")
    other = started("run-2")
    status, _, data = client.get("/v1/processes?run_id=run-1")
    assert status == 200 and [x["id"] for x in data["processes"]] == [p.id]
    assert data["processes"][0]["urls"] == ["http://127.0.0.1:4173/"] and "output" not in data["processes"][0]
    status, _, logs = client.get(f"/v1/processes/{p.id}/logs?lines=5")
    assert status == 200 and "up at" in logs["output"]
    status, _, stopped = client.post(f"/v1/processes/{p.id}/stop")
    assert status == 200 and stopped["status"] == "exited" and stopped["stopped_by"] == "person"
    assert not PROCESSES.items[p.id].running and PROCESSES.items[other.id].running
    status, _, data = client.get("/v1/processes?run_id=run-1&all=1")
    assert [x["status"] for x in data["processes"]] == ["exited"]
    assert client.get("/v1/processes/nope/logs")[0] == 404
    assert client.get("/v1/processes/nope/logs?lines=x")[0] == 404


def test_the_processes_need_the_app_token(serve, started):
    client = serve()
    p = started()
    assert client.get("/v1/processes", token=None)[0] == 401
    assert client.post(f"/v1/processes/{p.id}/stop", token=None)[0] == 401
    assert PROCESSES.items[p.id].running


def test_the_engine_stops_the_processes_when_it_stops(tmp_path, started):
    tokens = Tokens.generate()
    profile = Profile.open(tmp_path / "data")
    store = open_store(profile.store_url)
    app = build_app(profile, store, tokens)
    sock = bind("127.0.0.1", 0)
    server = make_server(app)
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15
    while not server.started:
        assert thread.is_alive() and time.monotonic() < deadline
        time.sleep(0.01)
    p = started()
    server.should_exit = True
    thread.join(30)
    sock.close()
    store.close()
    assert not PROCESSES.items[p.id].running and PROCESSES.items[p.id].stopped_by == "engine"


def test_a_cancelled_run_s_processes_stop_with_it(started):
    from ael.serve.processes_api import stop_run_processes

    mine, other = started("run-a"), started("run-b")
    assert stop_run_processes("run-a") == 1
    assert not PROCESSES.items[mine.id].running and PROCESSES.items[mine.id].stopped_by == "cancel"
    assert PROCESSES.items[other.id].running
