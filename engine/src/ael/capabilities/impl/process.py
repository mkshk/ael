"""`process.*`: dev servers and other long-running commands of the coding agent (ael.code.processes).

`process.start` is a command under D9, approved like `terminal.run` (or allowed by one of the person's rules);
it returns once the process prints a local address, opens `ready_port`, exits, or `wait_s` passes. A task may
stop, list and read only the processes whose folder it may run commands in (`terminal.run`).
"""
from __future__ import annotations

import asyncio
import os

from ... import terminal
from ...code.processes import PROCESSES, MAX_LIVE
from ...runtime.errors import CapabilityError
from . import terminal as terminal_impl

HEAD_LINES = 40


def _bad(message: str, kind: str = "InvalidArgument") -> CapabilityError:
    return CapabilityError(message, type=kind, retryable=False)


def _visible(ctx, p) -> bool:
    return ctx.allowed("terminal.run", p.cwd)


def _shown(ctx, p, tail: int = 0) -> dict:
    out = p.to_dict(tail)
    out["cwd"] = terminal_impl._shown(ctx, p.cwd)
    out.pop("run_id", None)
    out.setdefault("output", "")
    out.setdefault("stopped_by", "")
    out["exit_code"] = -1 if out["exit_code"] is None else out["exit_code"]
    return out


async def start(args: dict, ctx) -> dict:
    command = terminal_impl.check_command(args["command"])
    cwd = os.path.realpath(ctx.resolve(args.get("cwd") or "."))
    if not os.path.isdir(cwd):
        raise _bad(f"{args.get('cwd')} is not a folder", "NotFound")
    keys = terminal_impl.command_keys(ctx, args.get("keys"))
    terminal_impl.approved(ctx, command, keys)
    config = getattr(ctx.policy, "terminal", None) or terminal.TerminalConfig()
    prepared = terminal.prepare(command, cwd, os.environ, terminal.runtime_path(os.environ.get("AEL_RUNTIMES_DIR")),
                                config.container_for(cwd))
    terminal_impl.with_keys(prepared, keys)
    try:
        p = PROCESSES.start(command, cwd, ctx.run_id, prepared)
    except RuntimeError as exc:
        raise _bad(str(exc), "TooManyProcesses") from None
    ctx.log(f"started on {prepared.where}", process=p.id, command=command, where=prepared.where)
    port = args.get("ready_port")
    wait_s = max(0, min(int(args.get("wait_s") if args.get("wait_s") is not None else 20), 300))
    await asyncio.to_thread(PROCESSES.wait_ready, p, wait_s, int(port) if port else None)
    shown = _shown(ctx, p, HEAD_LINES)
    ctx.log("process", process=shown)
    if not p.running:
        ctx.log(f"the process exited at once, with code {p.exit_code}")
    return shown


def start_preview(args: dict, ctx) -> dict:
    command = terminal_impl.check_command(args["command"])
    cwd = os.path.realpath(ctx.resolve(args.get("cwd") or "."))
    preview = terminal_impl.command_preview(command, cwd, ctx, terminal_impl.command_keys(ctx, args.get("keys")))
    preview["keeps_running"] = True
    return preview


def stop(args: dict, ctx) -> dict:
    p = PROCESSES.items.get(str(args.get("id") or ""))
    if p is None or not _visible(ctx, p):
        raise _bad(f"there is no process {args.get('id')!r} this task may stop (process.list shows them)", "NotFound")
    PROCESSES.stop(p.id, "task")
    shown = _shown(ctx, p, 20)
    ctx.log("process", process=shown)
    return shown


def list_(args: dict, ctx) -> list[dict]:
    items = [p for p in PROCESSES.items.values() if _visible(ctx, p)]
    if not args.get("all"):
        items = [p for p in items if p.running]
    return [_shown(ctx, p) for p in sorted(items, key=lambda p: p.started)][:MAX_LIVE * 4]


def logs(args: dict, ctx) -> dict:
    p = PROCESSES.items.get(str(args.get("id") or ""))
    if p is None or not _visible(ctx, p):
        raise _bad(f"there is no process {args.get('id')!r} this task may read (process.list shows them)", "NotFound")
    tail = max(1, min(int(args.get("lines") or 100), 2000))
    shown = _shown(ctx, p, tail)
    text = shown["output"]
    if len(text) > 6000:
        shown["output"] = "[... earlier lines cut ...]\n" + text[-6000:]
    return shown
