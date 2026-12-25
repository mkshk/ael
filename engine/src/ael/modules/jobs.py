"""Running a `job` module: one process per call, in the module's own Python environment.

The engine starts `<venv python> <home>/<entry>`, writes the request as one JSON object on stdin and closes
it, then reads JSON lines from stdout:

    {"event": "progress", "fraction": 0.4, "message": "Transcribing"}   fraction may be null
    {"event": "log", "message": "..."}
    {"event": "result", "value": {...}}                                 the last line on success
    {"event": "error", "type": "ModuleFailed", "message": "..."}       the last line on failure

Every request carries `models_dir` (the module's models folder), `model` (the model's id and options) and
`device` (the variant's accelerator). Anything else on stdout is ignored; stderr is kept (its last 4 KB) for
the error message when the process fails without saying why.

Cancelling the call (a cancelled run, a timeout) ends the process at once, and its children with it.
The environment is the engine's minus secrets: no API keys or tokens reach a module, and nothing in it may go
online (HF_HUB_OFFLINE and friends; the runners themselves download nothing).
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import signal
import subprocess
import threading
from typing import Any, Callable, Iterator

from ..runtime.errors import CapabilityError

STDERR_TAIL = 4096
LINE_LIMIT = 1 << 20  # a result line may carry a long transcript
# environment variables a module process gets from the engine's; everything else stays behind
PASS_ENV = ("PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE",
            "LOCALAPPDATA", "APPDATA", "LANG", "LC_ALL", "LC_CTYPE", "DISPLAY", "XDG_RUNTIME_DIR",
            "CUDA_VISIBLE_DEVICES", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS")
OFFLINE_ENV = {"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1",
               "DO_NOT_TRACK": "1", "PYTHONNOUSERSITE": "1", "PYTHONUTF8": "1", "PYTHONUNBUFFERED": "1"}


def module_env(extra: dict | None = None, base: dict | None = None) -> dict[str, str]:
    source = os.environ if base is None else base
    env = {k: v for k, v in source.items() if k.upper() in PASS_ENV or k.startswith("LC_")}
    env.update(OFFLINE_ENV)
    env.update(extra or {})
    return env


def popen_kwargs() -> dict:
    """A new process group (POSIX session), so the whole tree can be ended at once."""
    if os.name == "nt":
        return {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {"start_new_session": True}


def kill_tree(pid: int) -> None:
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, check=False,
                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


class ModuleFailed(CapabilityError):
    def __init__(self, message: str, type: str = "ModuleFailed", retryable: bool = False):
        super().__init__(message, type=type, retryable=retryable)


# calls in progress per module, so the app is told not to replace or remove a module while it works
_active: dict[str, int] = {}
_active_lock = threading.Lock()


@contextlib.contextmanager
def track(module_id: str) -> Iterator[None]:
    with _active_lock:
        _active[module_id] = _active.get(module_id, 0) + 1
    try:
        yield
    finally:
        with _active_lock:
            _active[module_id] -= 1
            if not _active[module_id]:
                del _active[module_id]


def active(module_id: str) -> int:
    with _active_lock:
        return _active.get(module_id, 0)


async def run_job(module: Any, request: dict, on_event: Callable[[dict], None] | None = None,
                  extra_env: dict | None = None) -> Any:
    """Run one call of the installed job module `module` (ael.modules.Installed) and return its result."""
    with track(module.id):
        return await _run_job(module, request, on_event, extra_env)


async def _run_job(module: Any, request: dict, on_event: Callable[[dict], None] | None,
                   extra_env: dict | None) -> Any:
    entry = module.manifest.runtime.get("entry")
    script = module.home / entry
    if not script.is_file():
        raise ModuleFailed(f"the {module.manifest.name} module is damaged ({entry} is missing): install it again",
                           "ModuleUnavailable")
    payload = json.dumps({**request, "models_dir": str(module.models_dir), "device": module.accelerator},
                         ensure_ascii=False).encode("utf-8")
    env = module_env({"AEL_MODULE_HOME": str(module.home), **(extra_env or {})})
    try:
        proc = await asyncio.create_subprocess_exec(
            str(module.python), "-I", str(script), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, cwd=str(module.home), env=env, limit=LINE_LIMIT, **popen_kwargs())
    except OSError as exc:
        raise ModuleFailed(f"could not start the {module.manifest.name} module: {exc}", "ModuleUnavailable") from None
    tail = bytearray()

    async def drain_stderr() -> None:
        assert proc.stderr is not None
        while True:
            chunk = await proc.stderr.read(4096)
            if not chunk:
                return
            tail.extend(chunk)
            del tail[:-STDERR_TAIL]

    stderr_task = asyncio.ensure_future(drain_stderr())
    result: Any = None
    error: dict | None = None
    got_result = False
    try:
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(payload)
        await proc.stdin.drain()
        proc.stdin.close()
        while True:
            try:
                line = await proc.stdout.readline()
            except ValueError:  # a line over the limit
                raise ModuleFailed(f"the {module.manifest.name} module wrote a line over {LINE_LIMIT} bytes")
            if not line:
                break
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            kind = event.get("event")
            if kind == "result":
                result, got_result = event.get("value"), True
            elif kind == "error":
                error = event
            elif on_event is not None and kind in ("progress", "log"):
                on_event(event)
        code = await proc.wait()
        await stderr_task
    except asyncio.CancelledError:
        kill_tree(proc.pid)
        stderr_task.cancel()
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except (asyncio.TimeoutError, asyncio.CancelledError, ProcessLookupError):
            pass
        raise
    except BaseException:
        kill_tree(proc.pid)
        raise
    if error is not None:
        raise ModuleFailed(str(error.get("message") or "the module failed")[:2000],
                           str(error.get("type") or "ModuleFailed")[:60])
    if code != 0 or not got_result:
        detail = tail.decode("utf-8", "replace").strip().splitlines()[-6:]
        raise ModuleFailed(f"the {module.manifest.name} module stopped (exit code {code})"
                           + (": " + " | ".join(detail) if detail else ""))
    return result


def run_job_sync(module: Any, request: dict, timeout: float) -> Any:
    """`run_job` for callers on a worker thread (OCR inside document.extract_text): no progress events."""
    with track(module.id):
        return _run_job_sync(module, request, timeout)


def _run_job_sync(module: Any, request: dict, timeout: float) -> Any:
    entry = module.home / module.manifest.runtime.get("entry")
    payload = json.dumps({**request, "models_dir": str(module.models_dir), "device": module.accelerator},
                         ensure_ascii=False).encode("utf-8")
    try:
        proc = subprocess.Popen([str(module.python), "-I", str(entry)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, cwd=str(module.home),
                                env=module_env({"AEL_MODULE_HOME": str(module.home)}), **popen_kwargs())
    except OSError as exc:
        raise ModuleFailed(f"could not start the {module.manifest.name} module: {exc}", "ModuleUnavailable") from None
    try:
        out, err = proc.communicate(payload, timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_tree(proc.pid)
        proc.communicate()
        raise ModuleFailed(f"the {module.manifest.name} module took longer than {int(timeout)} s") from None
    result, got = None, False
    for line in out.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and event.get("event") == "error":
            raise ModuleFailed(str(event.get("message") or "the module failed")[:2000],
                               str(event.get("type") or "ModuleFailed")[:60])
        if isinstance(event, dict) and event.get("event") == "result":
            result, got = event.get("value"), True
    if proc.returncode != 0 or not got:
        detail = err.decode("utf-8", "replace").strip().splitlines()[-6:]
        raise ModuleFailed(f"the {module.manifest.name} module stopped (exit code {proc.returncode})"
                           + (": " + " | ".join(detail) if detail else ""))
    return result
