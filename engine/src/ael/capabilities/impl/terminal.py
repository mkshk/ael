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
    command = check_command(args["command"])
    cwd = os.path.realpath(ctx.resolve(args.get("cwd") or "."))
    if not os.path.isdir(cwd):
        raise CapabilityError(f"{args.get('cwd')} is not a folder", type="NotFound", retryable=False)
    keys = command_keys(ctx, args.get("keys"))
    approved(ctx, command, keys)
    return await execute(command, cwd, int(args.get("timeout_s") or 600), ctx, keys)


def run_preview(args: dict, ctx) -> dict:
    """What the person approves: the command, where it runs, the saved keys it gets (the engine adds the changes
    it would run, in a project the task created: ael.code.review)."""
    command = check_command(args["command"])
    cwd = os.path.realpath(ctx.resolve(args.get("cwd") or "."))
    return command_preview(command, cwd, ctx, command_keys(ctx, args.get("keys")))


def command_keys(ctx, names) -> list:
    """The saved API keys a command asks for (its `keys` input), each one the person gives commands (ael.keys)."""
    from ...keys import for_command

    try:
        return for_command(getattr(ctx.policy, "keys", None) or {}, names)
    except PermissionError as exc:
        raise CapabilityError(str(exc), type="PermissionDenied", retryable=False) from None
    except (LookupError, ValueError) as exc:
        raise CapabilityError(str(exc), type="InvalidArgument", retryable=False) from None


def with_keys(prepared, keys: list) -> None:
    """Each key into the command's environment as its variable (a container gets the variable's name on its command
    line and the value from the environment, so the value is never in a command line)."""
    for key in keys:
        value = key.secret()
        if not value:
            raise CapabilityError(f"the key {key.name} has no value yet: save it in Settings → API keys",
                                  type="KeyNotSet", retryable=False)
        prepared.env[key.command_env] = value
        if prepared.container is not None and isinstance(prepared.argv, list):
            at = len(prepared.argv) - 4  # before: image, "sh", "-c", command
            prepared.argv[at:at] = ["--env", key.command_env]


def check_command(command) -> str:
    if not isinstance(command, str) or not command.strip():
        raise CapabilityError("command must not be empty", type="InvalidArgument", retryable=False)
    if len(command) > terminal.MAX_COMMAND or "\0" in command:
        raise CapabilityError(f"the command is longer than {terminal.MAX_COMMAND} characters or holds a NUL",
                              type="InvalidArgument", retryable=False)
    return command


def command_preview(command: str, cwd: str, ctx, keys: list = ()) -> dict:
    config = getattr(ctx.policy, "terminal", None) or terminal.TerminalConfig()
    container = config.container_for(cwd)
    out = {"kind": "command", "command": command, "cwd": _shown(ctx, cwd),
           "where": f"container {container.image}" if container else "host"}
    if keys:  # it asks even under an allow rule (Policy.needs_approval): the card names each key and its variable
        out["keys"] = [{"name": k.name, "env": k.command_env} for k in keys]
    elif rule := config.allows(command):
        out["rule"] = rule
    return out


def approved(ctx, command: str, keys: list = ()) -> None:
    """The command about to run is the one the person approved, with the keys they saw (a command a tool works out,
    such as code.test's, could otherwise change between the approval and the run)."""
    preview = ctx.preview if isinstance(ctx.preview, dict) else {}
    shown = preview.get("command")
    if shown is not None and shown != command:
        raise CapabilityError(f"the command is now {command!r}, not {shown!r} as approved: ask again",
                              type="ApprovalStale", retryable=False)
    seen = [(k.get("name"), k.get("env")) for k in preview.get("keys") or [] if isinstance(k, dict)]
    if keys and seen != [(k.name, k.command_env) for k in keys]:
        raise CapabilityError("the keys this command gets are not the ones approved: ask again",
                              type="ApprovalStale", retryable=False)


def _shown(ctx, real: str) -> str:
    root = os.path.realpath(ctx.workdir)
    rel = os.path.relpath(real, root)
    return real if rel.startswith("..") else ("." if rel == "." else rel.replace(os.sep, "/"))


async def execute(command: str, cwd: str, timeout_s: int, ctx, keys: list = ()) -> dict:
    """Runs one command as terminal.run does (the approval is the caller's: the runtime's, before the call)."""
    timeout_s = max(1, min(timeout_s, MAX_TIMEOUT_S))
    config = getattr(ctx.policy, "terminal", None) or terminal.TerminalConfig()
    prepared = terminal.prepare(command, cwd, os.environ, terminal.runtime_path(os.environ.get("AEL_RUNTIMES_DIR")),
                                config.container_for(cwd))
    with_keys(prepared, keys)
    output = terminal.Output(lambda text: ctx.log("output", output=text),
                             tuple(prepared.env[k.command_env] for k in keys))
    rule = config.allows(command)
    ctx.log(f"running on {prepared.where}" + (f" (allowed by the rule \"{rule}\")" if rule and not keys else "")
            + (f" with {', '.join(f'{k.name} as {k.command_env}' for k in keys)}" if keys else ""),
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
