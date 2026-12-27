"""code.python: the docker command, result handling, and (when Docker is available) the real sandbox."""
import io
import json
import re
import shutil
import subprocess
import sys
import threading
import time

import pytest

from ael import sandbox
from ael.capabilities import Registry
from ael.checker import check_source
from ael.ir import lower
from ael.policy import Policy, PolicyError
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.errors import CapabilityError
from ael.sandbox import SandboxConfig, command, run

REG = Registry.default()
CONFIG = SandboxConfig(timeout_ms=10_000)


def docker_ready():
    if shutil.which("docker") is None:
        return False
    probe = subprocess.run(["docker", "image", "inspect", CONFIG.image], capture_output=True, timeout=30)
    return probe.returncode == 0


needs_docker = pytest.mark.skipif(not docker_ready(), reason=f"needs Docker and the image {CONFIG.image}")


# ------------------------------------------------------------------ without Docker


def test_the_command_isolates_and_takes_nothing_from_the_workflow():
    cmd = command(SandboxConfig(memory="128m", cpus=0.5, pids=32), "ael-code-x")
    text = " ".join(cmd[:-1])
    for flag in ("--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges",
                 "--user 65534:65534", "--memory 128m", "--memory-swap 128m", "--cpus 0.5", "--pids-limit 32",
                 "--pull never", "--rm"):
        assert flag in text, flag
    assert "-v" not in cmd and "--volume" not in cmd and "--mount" not in cmd and "--privileged" not in cmd
    assert cmd[-5:-1] == ["python:3.12-slim", "python", "-I", "-c"]


class FakeProc:
    """Stands in for `docker run`: answers the bootstrap's protocol with a canned outcome once stdin is closed."""

    def __init__(self, reply):
        self.reply, self.ready, self.returncode = reply, threading.Event(), None
        proc, payload = self, io.BytesIO()

        class Stdin:
            def write(self, data):
                payload.write(data)

            def close(self):
                out, err, proc.returncode = proc.reply(json.loads(payload.getvalue()))
                proc.out, proc.err = io.BytesIO(out), io.BytesIO(err)
                proc.ready.set()

        class Pipe:
            def __init__(self, name):
                self.name = name

            def read(self, n):
                proc.ready.wait()
                return getattr(proc, self.name).read(n)

        self.stdin, self.stdout, self.stderr = Stdin(), Pipe("out"), Pipe("err")

    def wait(self, timeout=None):
        self.ready.wait()
        return self.returncode

    def kill(self):
        pass


def fake_run(reply, **kw):
    return run(SandboxConfig(docker="sh", **kw), "code", {"x": 1}, runner=lambda cmd, **opts: FakeProc(reply))


def envelope(payload, stdout="", rc=0, result=None, early=b""):
    return early + b"\n" + payload["nonce"].encode() + json.dumps(
        {"stdout": stdout, "cut": False, "rc": rc, "result": result}).encode()


def test_results_are_read_from_the_envelope():
    r = fake_run(lambda p: (envelope(p, "hi\n", result={"x": p["input"]["x"]}, early=b"raw"), b"", 0))
    assert r["stdout"] == "hi\nraw" and r["result"] == {"x": 1} and r["exit_code"] == 0 and not r["truncated"]


def test_failures_are_typed():
    with pytest.raises(CapabilityError) as e:
        fake_run(lambda p: (envelope(p, rc=2), b"Traceback: boom", 0))
    assert e.value.type == "CodeFailed" and "exit code 2" in str(e.value) and "boom" in str(e.value)
    with pytest.raises(CapabilityError) as e:
        fake_run(lambda p: (b"", b"Unable to find image 'x' locally\nNo such image: x", 125))
    assert e.value.type == "SandboxUnavailable" and "docker pull" in str(e.value)
    with pytest.raises(CapabilityError) as e:
        fake_run(lambda p: (b"partial", b"", 137))
    assert e.value.type == "CodeFailed" and "memory" in str(e.value)


def test_output_is_capped():
    r = fake_run(lambda p: (envelope(p, "y" * 50), b"e" * 80, 0), max_output_bytes=20)
    assert r["stdout"] == "y" * 20 and r["stderr"] == "e" * 20 and r["truncated"]


class HangingProc:
    """A `docker run` client that never ends by itself: its pipes stay open until it is killed."""

    def __init__(self, cmd):
        self.cmd, self.returncode, self.killed = cmd, None, threading.Event()
        self.stdin = io.BytesIO()
        proc = self

        class Pipe:
            def read(self, n):
                proc.killed.wait()
                return b""

        self.stdout, self.stderr = Pipe(), Pipe()

    def wait(self, timeout=None):
        if not self.killed.is_set() and timeout is not None:
            raise subprocess.TimeoutExpired(self.cmd, timeout)
        self.killed.wait()
        return self.returncode

    def kill(self):
        self.returncode = -9
        self.killed.set()


class FakeDocker:
    """The docker CLI and daemon, for a run whose time is up. By default the daemon is still creating the
    container when the first `docker rm -f` comes, so that rm finds nothing (and, like Docker, prints nothing and
    exits 0). The container is created after that rm, and `ps` lists it only from its `hidden_for + 1`-th call
    on. It never starts, so `--rm` never removes it. `hidden_for=None`: it is never created. `started=True`: it is
    running when the time is up, and the first rm removes it. Two other containers must outlive the run."""

    OTHERS = {"db": {}, "ael-code-0123456789ab": {"ael": "code.python"}}

    def __init__(self, hidden_for=0, started=False):
        self.hidden_for, self.started = hidden_for, started
        self.containers = dict(self.OTHERS)  # name -> labels
        self.name = self.pending = self.creating = self.proc = None
        self.calls = []

    def popen(self, cmd, **opts):
        self.name = cmd[cmd.index("--name") + 1]
        key, _, value = cmd[cmd.index("--label") + 1].partition("=")
        if self.started:
            self.containers[self.name] = {key: value}
        else:
            self.pending = {key: value}  # the create request is on its way to the daemon
        self.proc = HangingProc(cmd)
        return self.proc

    def cli(self, cmd, **opts):
        args = cmd[1:]
        self.calls.append(args)
        out = ""
        if args[:2] == ["rm", "-f"]:
            if args[2] in self.containers:
                del self.containers[args[2]]
                out = args[2] + "\n"
            elif self.pending is not None and self.hidden_for is not None:
                self.creating, self.pending = self.pending, None
        elif args[:3] == ["ps", "-a", "-q"]:
            if self.creating is not None:
                if self.hidden_for == 0:
                    self.containers[self.name], self.creating = self.creating, None
                else:
                    self.hidden_for -= 1
            filters = [args[i + 1].partition("=")[::2] for i, a in enumerate(args) if a == "--filter"]
            out = "".join(f"id-{n}\n" for n, labels in self.containers.items()
                          if all(self.matches(n, labels, key, value) for key, value in filters))
        else:
            raise AssertionError(f"unexpected docker command {args}")
        return subprocess.CompletedProcess(cmd, 0, out, "")

    @staticmethod
    def matches(name, labels, key, value):
        if key == "name":
            return re.search(value, name) is not None
        label, _, want = value.partition("=")
        return key == "label" and labels.get(label) == want

    def left_over(self):
        """The run's containers once the daemon has done what it was asked: it finishes a create in progress."""
        if self.creating is not None:
            self.containers[self.name], self.creating = self.creating, None
        return set(self.containers) - set(self.OTHERS)

    def time_out(self):
        with pytest.raises(CapabilityError) as e:
            run(SandboxConfig(docker=sys.executable, timeout_ms=10), "while True: pass", None,
                runner=self.popen, cli=self.cli)
        assert e.value.type == "SandboxTimeout" and self.proc.returncode == -9
        rm = ["rm", "-f", self.name]
        ps = ["ps", "-a", "-q", "--filter", f"name=^{self.name}$", "--filter", "label=ael=code.python"]
        assert all(a in (rm, ps) for a in self.calls), self.calls  # only this run's container is named
        assert {n: self.containers[n] for n in self.OTHERS} == self.OTHERS


@pytest.mark.parametrize("hidden_for", [0, 3])
def test_a_container_created_after_the_kill_is_removed(hidden_for):
    docker = FakeDocker(hidden_for=hidden_for)
    docker.time_out()
    assert docker.left_over() == set()
    assert [a[0] for a in docker.calls].count("rm") == 2  # the first found nothing, the second removed it


def test_a_running_container_is_removed_at_once():
    docker = FakeDocker(started=True)
    docker.time_out()
    assert docker.calls == [["rm", "-f", docker.name]]  # removed: nothing to watch for
    assert docker.left_over() == set()


def test_the_watch_for_a_late_container_is_bounded(monkeypatch):
    monkeypatch.setattr(sandbox, "LATE_CONTAINER_WAIT_S", 0.3)
    docker = FakeDocker(hidden_for=None)
    started = time.monotonic()
    docker.time_out()
    assert time.monotonic() - started < 3 and [a[0] for a in docker.calls].count("rm") == 1
    assert [a[0] for a in docker.calls].count("ps") >= 2  # it kept watching until the time was up
    assert docker.left_over() == set()


def test_without_docker_on_path():
    with pytest.raises(CapabilityError) as e:
        run(SandboxConfig(docker="no-such-docker-binary"), "print(1)", None)
    assert e.value.type == "SandboxUnavailable"


def test_sandbox_policy_section():
    p = Policy.from_dict({"permissions": {"code.python": ["*"]},
                          "sandbox": {"image": "python:3.13-slim", "memory": "512M", "cpus": 2, "timeout": "1m"}},
                         base="/")
    assert p.sandbox.memory == "512m" and p.sandbox.cpus == 2.0 and p.sandbox.timeout_ms == 60_000
    assert "no network" in p.describe()
    for bad in ({"memory": "lots"}, {"cpus": 0}, {"pids": -1}, {"network": "bridge"}, {"timeout": "x"}):
        with pytest.raises(PolicyError):
            Policy.from_dict({"sandbox": bad}, base="/")


SRC = """
workflow count {
  input { text: String }
  permissions { code.python: ["*"] }
  step words {
    use code.python
    code: "RESULT = {'words': len(INPUT.split())}"
    input: input.text
  }
  output { n = words.result }
}
"""


def compile_src(src):
    result = check_source(src, REG)
    assert result.ok, [d.message for d in result.diagnostics.errors]
    return lower(result, src)


def test_code_needs_its_own_grant():
    doc = compile_src(SRC)
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    r = Runtime(doc, b, RunOptions(policy=Policy.from_dict({}, base="/"))).run_sync("count", {"text": "a b"})
    assert r.error["type"] == "PermissionDenied" and "code.python" in r.error["message"]
    no_grant = SRC.replace('permissions { code.python: ["*"] }', "permissions: read_only")
    assert check_source(no_grant, REG).ok  # effect read: allowed statically, but the scope is never granted
    assert "E0304" in [d.code for d in check_source(SRC.replace(
        'permissions { code.python: ["*"] }', 'permissions { filesystem.read: ["/"] }'), REG).diagnostics.errors]


# ------------------------------------------------------------------ with Docker


@needs_docker
def test_real_sandbox_runs_code_with_input_and_result():
    r = run(CONFIG, "import os\nprint('hello', INPUT['n'])\nRESULT = {'sq': INPUT['n'] ** 2, 'uid': os.getuid()}",
            {"n": 7})
    assert r["stdout"] == "hello 7\n" and r["result"] == {"sq": 49, "uid": 65534} and r["exit_code"] == 0


@needs_docker
def test_real_sandbox_has_no_network_no_host_files_and_a_read_only_root():
    probe = """
import socket
out = {}
try:
    socket.create_connection(("1.1.1.1", 53), timeout=2); out["net"] = "open"
except OSError as e:
    out["net"] = "blocked"
try:
    open("/usr/x", "w"); out["root"] = "writable"
except OSError:
    out["root"] = "read-only"
open("/tmp/scratch", "w").write("ok")
out["tmp"] = open("/tmp/scratch").read()
out["mounts"] = [l.split()[1] for l in open("/proc/mounts") if l.split()[1].startswith(("/home", "/mnt", "/root", "/Users"))]
out["interfaces"] = sorted(n for _, n in socket.if_nameindex())
RESULT = out
"""
    r = run(CONFIG, probe, None)["result"]
    assert r == {"net": "blocked", "root": "read-only", "tmp": "ok", "mounts": [], "interfaces": ["lo"]}


@needs_docker
def test_real_sandbox_limits():
    with pytest.raises(CapabilityError) as e:
        run(SandboxConfig(timeout_ms=2000), "while True: pass", None)
    assert e.value.type == "SandboxTimeout"
    with pytest.raises(CapabilityError) as e:
        run(SandboxConfig(memory="64m", timeout_ms=20_000), "x = bytearray(400 * 1024 * 1024)", None)
    assert e.value.type == "CodeFailed"
    with pytest.raises(CapabilityError) as e:
        # more processes than the pids limit allows: the children only wait, so the main process reaches
        # the limit at once (a fork bomb that keeps forking can churn past the timeout on a slow machine)
        run(CONFIG, "import os, time\nfor _ in range(200):\n    if os.fork() == 0:\n        time.sleep(60)", None)
    assert e.value.type == "CodeFailed"
    r = run(SandboxConfig(max_output_bytes=1000), "print('z' * 100000)\nRESULT = 1", None)
    assert len(r["stdout"]) == 1000 and r["truncated"] and r["result"] == 1
    assert ael_containers() == ""  # every container is gone, killed ones included


@needs_docker
def test_real_sandbox_removes_a_container_created_after_the_kill():
    # the time is up within a millisecond: `docker rm -f` comes while the daemon is still creating the container,
    # which appears a few hundred ms after the client is killed and never starts (it used to stay "Created")
    for _ in range(3):
        with pytest.raises(CapabilityError) as e:
            run(SandboxConfig(timeout_ms=1), "while True: pass", None)
        assert e.value.type == "SandboxTimeout"
    time.sleep(1)  # a container a run failed to remove can take a few hundred ms to appear
    assert ael_containers() == ""


def ael_containers():
    return subprocess.run(["docker", "ps", "-a", "--filter", "label=ael=code.python", "-q"], capture_output=True,
                          text=True, timeout=30).stdout.strip()


@needs_docker
def test_real_sandbox_errors():
    with pytest.raises(CapabilityError, match="ZeroDivisionError"):
        run(CONFIG, "1 / 0", None)
    with pytest.raises(CapabilityError, match="RESULT cannot be returned"):
        run(CONFIG, "RESULT = object()", None)
    with pytest.raises(CapabilityError) as e:
        run(SandboxConfig(image="ael-no-such-image:0"), "print(1)", None)
    assert e.value.type == "SandboxUnavailable"


@needs_docker
def test_workflow_with_the_real_sandbox():
    doc = compile_src(SRC)
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    policy = Policy.from_dict({"permissions": {"code.python": ["*"]}}, base="/", source="test")
    r = Runtime(doc, b, RunOptions(policy=policy)).run_sync("count", {"text": "one two three"})
    assert r.ok, r.error
    assert r.outputs == {"n": {"words": 3}}
