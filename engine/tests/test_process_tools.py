"""process.* (desktop M14): dev servers and other long-running commands, their output and addresses, and who
may see and stop them."""
import asyncio
import socket
import sys
import time

import pytest

from ael.capabilities.impl import process as process_impl
from ael.code import processes
from ael.code.processes import PROCESSES
from ael.permissions import PermissionSet
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

SERVER = '''import http.server, socketserver, sys
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass
with socketserver.TCPServer(("127.0.0.1", 0), H) as s:
    print("\\x1b[32mready\\x1b[0m at http://0.0.0.0:%d/" % s.server_address[1], flush=True)
    s.serve_forever()
'''


def ctx_for(root, run_id="run"):
    perms = PermissionSet.from_values({"terminal.run": [str(root)]}, str(root))
    return CallContext(run_id, "node", "process.start", 1, permissions=perms, workdir=str(root))


def py(script):
    return f'"{sys.executable}" {script}'


@pytest.fixture
def folder(tmp_path):
    (tmp_path / "server.py").write_text(SERVER)
    (tmp_path / "quick.py").write_text("print('done')\nraise SystemExit(3)\n")
    yield tmp_path
    for p in list(PROCESSES.items.values()):
        if p.cwd.startswith(str(tmp_path)) and p.running:
            PROCESSES.stop(p.id, "test")


def start(folder, command, **args):
    return asyncio.run(process_impl.start({"command": command, **args}, ctx_for(folder)))


def test_a_dev_server_starts_shows_its_address_and_stops(folder):
    got = start(folder, py("server.py"), wait_s=30)
    assert got["status"] == "running" and got["where"] == "host" and got["cwd"] == "."
    [url] = got["urls"]
    assert url.startswith("http://localhost:") and "\x1b" not in got["output"] and "ready at" in got["output"]
    port = got["ports"][0]
    with socket.create_connection(("127.0.0.1", port), timeout=5):
        pass
    ctx = ctx_for(folder)
    assert [p["id"] for p in process_impl.list_({}, ctx)] == [got["id"]]
    assert "ready at" in process_impl.logs({"id": got["id"]}, ctx)["output"]
    stopped = process_impl.stop({"id": got["id"]}, ctx)
    assert stopped["status"] == "exited" and stopped["stopped_by"] == "task"
    assert process_impl.list_({}, ctx) == [] and len(process_impl.list_({"all": True}, ctx)) == 1


def test_a_command_that_exits_at_once_reports_its_code(folder):
    got = start(folder, py("quick.py"), wait_s=30)
    assert got["status"] == "exited" and got["exit_code"] == 3 and "done" in got["output"]


def test_ready_port_waits_for_the_port(folder):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    (folder / "late.py").write_text(f'''import socket, time
time.sleep(0.5)
s = socket.socket(); s.bind(("127.0.0.1", {port})); s.listen()
print("listening", flush=True)
time.sleep(60)
''')
    t = time.monotonic()
    got = start(folder, py("late.py"), ready_port=port, wait_s=30)
    assert got["status"] == "running" and time.monotonic() - t >= 0.4


def test_a_task_sees_and_stops_only_processes_in_its_folders(folder, tmp_path_factory):
    got = start(folder, py("server.py"), wait_s=30)
    other = ctx_for(tmp_path_factory.mktemp("other"), run_id="other")
    assert process_impl.list_({}, other) == []
    for fn in (process_impl.stop, process_impl.logs):
        with pytest.raises(CapabilityError) as e:
            fn({"id": got["id"]}, other)
        assert e.value.type == "NotFound"
    assert PROCESSES.items[got["id"]].running


def test_at_most_so_many_processes_run(folder, monkeypatch):
    monkeypatch.setattr(processes, "MAX_LIVE", 1)
    start(folder, py("server.py"), wait_s=30)
    with pytest.raises(CapabilityError) as e:
        start(folder, py("server.py"), wait_s=30)
    assert e.value.type == "TooManyProcesses"


def test_a_command_other_than_the_approved_one_does_not_start(folder):
    ctx = ctx_for(folder)
    ctx.preview = {"kind": "command", "command": py("quick.py")}
    with pytest.raises(CapabilityError) as e:
        asyncio.run(process_impl.start({"command": py("server.py")}, ctx))
    assert e.value.type == "ApprovalStale" and not any(p.cwd == str(folder) and p.running
                                                       for p in PROCESSES.items.values())


def test_the_preview_says_it_keeps_running(folder):
    p = process_impl.start_preview({"command": "npm run dev"}, ctx_for(folder))
    assert p == {"kind": "command", "command": "npm run dev", "cwd": ".", "where": "host", "keeps_running": True}


def test_stop_all_stops_every_process(folder):
    a = start(folder, py("server.py"), wait_s=30)
    PROCESSES.stop_all()
    assert not PROCESSES.items[a["id"]].running and PROCESSES.items[a["id"]].stopped_by == "engine"
