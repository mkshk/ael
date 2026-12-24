"""`terminal.run`: one command of the coding agent, in the opened folder (D9; see ael.terminal).

The runtime has already checked `cwd` against the `terminal.run` grant and, unless
the command matches an allow rule, waited for the person's approval of this exact
command. The command's output is streamed to the app as `capability_log` events
(`output`); the agent gets its exit code and the start and end of its output.
"""
from __future__ import annotations

import asyncio
import os
import sys
import time

from ... import terminal
from ...runtime.errors import CapabilityError

MAX_TIMEOUT_S = 3600


async def run(args: dict, ctx) -> dict:
    command = args["command"]
    if not isinstance(command, str) or not command.strip():
        raise CapabilityError("command must not be empty", type="InvalidArgument", retryable=False)
    if len(command) > terminal.MAX_COMMAND or "\0" in command:
        raise CapabilityError(f"the command is longer than {terminal.MAX_COMMAND} characters or holds a NUL",
                              type="InvalidArgument", retryable=False)
    cwd = os.path.realpath(ctx.resolve(args.get("cwd") or "."))
    if not os.path.isdir(cwd):
        raise CapabilityError(f"{args.get('cwd')} is not a folder", type="NotFound", retryable=False)
    timeout_s = max(1, min(int(args.get("timeout_s") or 600), MAX_TIMEOUT_S))
    config = getattr(ctx.policy, "terminal", None) or terminal.TerminalConfig()
    prepared = terminal.prepare(command, cwd, os.environ, terminal.runtime_path(os.environ.get("AEL_RUNTIMES_DIR")),
                                config.container_for(cwd))
    output = terminal.Output(lambda text: ctx.log("output", output=text))
    rule = config.allows(command)
    ctx.log(f"running on {prepared.where}" + (f" (allowed by the rule \"{rule}\")" if rule else ""),
            command=command, where=prepared.where)
    started = time.monotonic()
    proc = terminal.start(prepared)
    reader = terminal.drain(proc, output)
    finished = False
    try:
        finished = await asyncio.to_thread(terminal.wait, proc, timeout_s)
    finally:
        if not finished:  # timed out, or the run was cancelled or stopped
            await asyncio.to_thread(terminal.kill_tree, proc, prepared, sys.platform)
        await asyncio.to_thread(reader.join, 10)
    text, cut = output.text()
    result = {"command": command, "exit_code": proc.returncode if finished else -1, "output": text,
              "duration_ms": round((time.monotonic() - started) * 1000), "timed_out": not finished,
              "truncated": cut, "where": prepared.where}
    return result
