"""Commands of the coding agent (`terminal.run`), and the policy's `[terminal]` section.

This is the one place AEL runs generated code on the host, decision D9 in the
desktop plan: a command runs in a folder the person opened, and only after the
person approves that exact command, or when it matches an allow rule the person
wrote in the policy. See docs/SECURITY.md, "The coding agent (decision D9)".

    [terminal]
    allow = ["npm test", "npm run *", "pytest *"]

    [[terminal.containers]]          # optional: run this folder's commands in a container
    folder = "~/code/site"
    image = "node:24-bookworm"       # must already be present: AEL never pulls images
    runtime = "docker"               # or "podman"
    network = "bridge"               # or "none"

**Allow rules.** A rule is words separated by spaces. A command matches when it
has the same words, where `*` stands for exactly one word, or, as the last word,
for any number of words. A command matches no rule when any of its words holds a
character outside `A-Z a-z 0-9 _ . / : = @ + , -`: so no shell operator,
quote, variable, glob, redirection or line break (`; & | < > $ ` ( ) * ? ~ ! ^ %`
and so on) can ride along with an allowed command, on any shell, including
cmd.exe, which interprets those characters even in the arguments of `.cmd` and
`.bat` files. A word that `*` matches may not be an absolute path or contain a
`..` segment. Everything else needs an approval.

**Where commands run.** In the person's login shell (`$SHELL -l -c`, if it is
sh, bash, zsh, dash or ksh; else `/bin/sh -c`) on macOS and Linux, and in
`cmd.exe /d /s /c` on Windows, with the working folder inside the granted one,
no input, and a clean environment: the variables a shell and the person's tools
need, never the engine's own (`AEL_*`, model keys and tokens). The Workspace's
managed runtimes come first on PATH. A folder listed in `[[terminal.containers]]`
runs its commands in a fresh container of that image instead, with only that
folder mounted.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping

from .runtime.errors import CapabilityError

KEYS = {"allow", "containers"}
CONTAINER_KEYS = {"folder", "image", "runtime", "network"}
WORD = re.compile(r"^[A-Za-z0-9_./:=@+,-]+$")
RULE_WORD = re.compile(r"^(?:\*|[A-Za-z0-9_./:=@+,-]+)$")
IMAGE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_./:@-]*$")
LOGIN_SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}
MAX_COMMAND = 8000
OUTPUT_HEAD = 1000  # characters kept from the start of a command's output
OUTPUT_TAIL = 2500  # and from its end: what the agent sees (the person sees everything, streamed)
STREAM_LIMIT = 2_000_000  # characters of output streamed to the app per command; the rest is counted
MARKER_FILE = ".ael-runtime.json"

# The environment a command gets: these names, from the engine's own environment. Never AEL_*, never keys.
PASS = (
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP",
    "SSH_AUTH_SOCK", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy",
    "no_proxy", "all_proxy", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
    "XDG_STATE_HOME", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS",
    # Windows (compared without case)
    "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME", "USERDOMAIN",
    "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432",
    "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "HOMEDRIVE", "HOMEPATH", "PUBLIC", "ALLUSERSPROFILE",
    "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
)
PASS_PREFIXES = ("LC_",)
# Set for every command: nothing waits for input that never comes, and nothing pages.
FIXED = {"GIT_TERMINAL_PROMPT": "0", "PAGER": "cat", "GIT_PAGER": "cat", "NO_COLOR": "1"}


@dataclass(frozen=True)
class Container:
    folder: str  # absolute and resolved
    image: str
    runtime: str = "docker"
    network: str = "bridge"


@dataclass(frozen=True)
class TerminalConfig:
    allow: tuple[tuple[str, ...], ...] = ()
    containers: tuple[Container, ...] = ()

    @classmethod
    def from_dict(cls, data: Any, where: str, base: str) -> "TerminalConfig":
        if not isinstance(data, dict):
            raise ValueError(f"{where}: [terminal] must be a table")
        unknown = set(data) - KEYS
        if unknown:
            raise ValueError(f"{where}: unknown [terminal] keys {', '.join(sorted(unknown))}")
        rules = data.get("allow", [])
        if not isinstance(rules, list) or not all(isinstance(r, str) for r in rules):
            raise ValueError(f"{where}: terminal.allow must be a list of strings")
        allow = []
        for rule in rules:
            words = tuple(rule.split())
            if not words or words[0] == "*" or not all(RULE_WORD.match(w) for w in words):
                raise ValueError(f"{where}: terminal.allow rule {rule!r} must be words of A-Z a-z 0-9 _ . / : = @ + , - "
                                 "or *, starting with a program name")
            allow.append(words)
        raw = data.get("containers", [])
        if not isinstance(raw, list):
            raise ValueError(f"{where}: [[terminal.containers]] must be an array of tables")
        containers = []
        for i, entry in enumerate(raw):
            at = f"{where}: terminal.containers[{i}]"
            if not isinstance(entry, dict):
                raise ValueError(f"{at} must be a table")
            unknown = set(entry) - CONTAINER_KEYS
            if unknown:
                raise ValueError(f"{at}: unknown keys {', '.join(sorted(unknown))}")
            folder, image = entry.get("folder"), entry.get("image")
            if not isinstance(folder, str) or not folder.strip():
                raise ValueError(f"{at}: folder must be a path")
            if not isinstance(image, str) or not IMAGE.match(image):
                raise ValueError(f"{at}: image must be an image name such as \"node:24-bookworm\"")
            runtime = entry.get("runtime", "docker")
            if runtime not in ("docker", "podman"):
                raise ValueError(f"{at}: runtime must be \"docker\" or \"podman\"")
            network = entry.get("network", "bridge")
            if network not in ("bridge", "none"):
                raise ValueError(f"{at}: network must be \"bridge\" or \"none\"")
            path = os.path.expanduser(folder)
            if not os.path.isabs(path):
                path = os.path.join(base, path)
            containers.append(Container(os.path.realpath(path), image, runtime, network))
        return cls(tuple(allow), tuple(containers))

    def allows(self, command: Any, windows: bool = sys.platform == "win32") -> str | None:
        """The allow rule `command` matches, or None (then it needs an approval)."""
        words = command_words(command)
        if words is None:
            return None
        for rule in self.allow:
            if rule_matches(rule, words, windows):
                return " ".join(rule)
        return None

    def container_for(self, cwd: str) -> Container | None:
        """The container a command in `cwd` runs in: the entry with the longest folder containing it."""
        best = None
        for c in self.containers:
            if (cwd == c.folder or cwd.startswith(c.folder.rstrip(os.sep) + os.sep)) and \
                    (best is None or len(c.folder) > len(best.folder)):
                best = c
        return best

    def describe(self) -> list[str]:
        lines = []
        if self.allow:
            lines.append("  commands allowed without approval: " + "; ".join(" ".join(r) for r in self.allow))
        for c in self.containers:
            lines.append(f"  commands in {c.folder} run in {c.runtime} image {c.image} (network {c.network})")
        return lines


def command_words(command: Any) -> list[str] | None:
    """The command's words, if every one is plain (see the module's docstring); else None."""
    if not isinstance(command, str) or not command.strip() or len(command) > MAX_COMMAND:
        return None
    words = command.replace("\t", " ").split(" ")
    words = [w for w in words if w]
    if not words or not all(WORD.match(w) for w in words):
        return None
    return words


def _safe_wild(word: str) -> bool:
    """A word a `*` may stand for: not an absolute path, no `..` segment."""
    if word.startswith("/") or re.match(r"^[A-Za-z]:", word):
        return False
    return ".." not in re.split(r"[/=,:]", word)


def rule_matches(rule: tuple[str, ...], words: list[str], windows: bool = False) -> bool:
    def same(a: str, b: str) -> bool:
        return a.lower() == b.lower() if windows else a == b

    if not same(rule[0], words[0]):
        return False
    i = 1
    for j, part in enumerate(rule[1:], start=1):
        last = j == len(rule) - 1
        if part == "*" and last:
            return all(_safe_wild(w) for w in words[i:])
        if i >= len(words):
            return False
        if part == "*":
            if not _safe_wild(words[i]):
                return False
        elif words[i] != part:
            return False
        i += 1
    return i == len(words)


def command_env(environ: Mapping[str, str], windows: bool = sys.platform == "win32") -> dict[str, str]:
    """The clean environment for a command (see PASS)."""
    names = {n.upper() for n in PASS} if windows else set(PASS)
    out = {}
    for name, value in environ.items():
        key = name.upper() if windows else name
        if key in names or any(name.startswith(p) for p in PASS_PREFIXES):
            out[name] = value
    out.update(FIXED)
    return out


def runtime_path(runtimes_dir: str | None) -> list[str]:
    """The PATH entries of the Workspace's managed runtimes (the desktop app's `runtimes/` folder)."""
    if not runtimes_dir or not os.path.isdir(runtimes_dir):
        return []
    entries: list[str] = []
    for child in sorted(Path(runtimes_dir).iterdir()):
        marker = child / MARKER_FILE
        try:
            data = json.loads(marker.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        for rel in data.get("path", []) if isinstance(data, dict) else []:
            if not isinstance(rel, str) or os.path.isabs(rel) or ".." in Path(rel).parts:
                continue
            full = os.path.realpath(child / rel)
            if full.startswith(os.path.realpath(child)) and os.path.isdir(full):
                entries.append(full)
    return entries


def login_shell(environ: Mapping[str, str]) -> list[str]:
    shell = environ.get("SHELL", "")
    if os.path.isabs(shell) and os.path.basename(shell) in LOGIN_SHELLS and os.access(shell, os.X_OK):
        return [shell, "-l", "-c"]
    return ["/bin/sh", "-c"]


# Runs the command with the runtimes first on PATH, after the login shell's profile has set its own PATH.
POSIX_SCRIPT = 'if [ -n "$AEL_PATH_PREFIX" ]; then PATH="$AEL_PATH_PREFIX$PATH"; export PATH; fi; ' \
               'unset AEL_PATH_PREFIX; c="$AEL_COMMAND"; unset AEL_COMMAND; eval "$c"'


@dataclass
class Prepared:
    argv: list[str] | str  # a string on Windows: cmd.exe's command line, given to CreateProcess as it is
    env: dict[str, str]
    cwd: str | None
    where: str  # "host" or "container <image>"
    container: str | None = None  # the container's name, to remove it when the command is stopped
    runtime: str | None = None


def prepare(command: str, cwd: str, environ: Mapping[str, str], runtimes: list[str],
            container: Container | None = None, platform: str = sys.platform) -> Prepared:
    windows = platform == "win32"
    if container is not None:
        rel = os.path.relpath(cwd, container.folder)
        inside = "/workspace" if rel == "." else "/workspace/" + rel.replace(os.sep, "/")
        name = "ael-terminal-" + secrets.token_hex(6)
        argv = [container.runtime, "run", "--rm", "--pull", "never", "--init", "--name", name,
                "--label", "ael=terminal.run", "--network", container.network,
                "--security-opt", "no-new-privileges",
                "--volume", f"{container.folder}:/workspace", "--workdir", inside,
                "--env", "HOME=/tmp", "--env", "GIT_TERMINAL_PROMPT=0", "--env", "NO_COLOR=1"]
        if not windows and hasattr(os, "getuid"):
            argv += ["--user", f"{os.getuid()}:{os.getgid()}"]  # files it creates belong to the person
        argv += [container.image, "sh", "-c", command]
        env = command_env(environ, windows)
        return Prepared(argv, env, None, f"container {container.image}", name, container.runtime)
    env = command_env(environ, windows)
    if windows:
        if runtimes:
            key = next((k for k in env if k.upper() == "PATH"), "PATH")
            env[key] = os.pathsep.join(runtimes + [env.get(key, "")])
        comspec = env.get("COMSPEC") or next((v for k, v in env.items() if k.upper() == "COMSPEC"), None) \
            or os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "cmd.exe")
        return Prepared(f'"{comspec}" /d /s /c "{command}"', env, cwd, "host")
    env["AEL_COMMAND"] = command
    if runtimes:
        env["AEL_PATH_PREFIX"] = "".join(p + os.pathsep for p in runtimes)
    return Prepared(login_shell(environ) + [POSIX_SCRIPT], env, cwd, "host")


class Output:
    """A command's output: everything is streamed (up to STREAM_LIMIT), the head and the tail are kept."""

    def __init__(self, emit: Callable[[str], None], secrets: tuple[str, ...] = ()):
        self.emit = emit
        # secret values the command was given (saved keys): masked before any of the output is kept or streamed;
        # the last few characters wait for the next chunk, so a value split between two chunks is masked too
        self.secrets = tuple(sorted({s for s in secrets if s}, key=len, reverse=True))
        self.carry = ""
        self.head = ""
        self.tail = ""
        self.total = 0
        self.streamed = 0
        self.pending: list[str] = []
        self.last_flush = time.monotonic()
        self.lock = threading.Lock()

    def _masked(self, text: str, final: bool = False) -> str:
        if not self.secrets:
            return text
        buf = self.carry + text
        cut = len(buf) if final else max(0, len(buf) - (len(self.secrets[0]) - 1))
        for secret in self.secrets:  # a value that starts before the cut and ends after it waits whole
            start = buf.find(secret, max(0, cut - len(secret) + 1))
            while 0 <= start < cut < start + len(secret):
                cut = start
                start = buf.find(secret, max(0, cut - len(secret) + 1))
        self.carry = buf[cut:]
        from . import redact

        return redact.text(buf[:cut], list(self.secrets))

    def add(self, text: str, final: bool = False) -> None:
        with self.lock:
            text = self._masked(text, final)
            self.total += len(text)
            if len(self.head) < OUTPUT_HEAD:
                room = OUTPUT_HEAD - len(self.head)
                self.head += text[:room]
            self.tail = (self.tail + text)[-(OUTPUT_TAIL + OUTPUT_HEAD):]
            if self.streamed < STREAM_LIMIT:
                piece = text[:STREAM_LIMIT - self.streamed]
                self.streamed += len(piece)
                self.pending.append(piece)
            if time.monotonic() - self.last_flush > 0.25 or sum(map(len, self.pending)) > 16_000:
                self._flush()

    def _flush(self) -> None:
        if self.pending:
            self.emit("".join(self.pending))
            self.pending = []
        self.last_flush = time.monotonic()

    def flush(self) -> None:
        if self.carry:
            self.add("", final=True)
        with self.lock:
            self._flush()

    def text(self) -> tuple[str, bool]:
        """What the agent sees: all of it if short, else the head and the tail with a marker between."""
        if self.total <= OUTPUT_HEAD + OUTPUT_TAIL:
            return self.tail, False  # the tail keeps the last OUTPUT_HEAD + OUTPUT_TAIL characters: all of it
        cut = self.total - OUTPUT_HEAD - OUTPUT_TAIL
        return f"{self.head}\n[... {cut} characters cut ...]\n{self.tail[-OUTPUT_TAIL:]}", True


def kill_tree(proc: subprocess.Popen, prepared: Prepared, platform: str = sys.platform) -> None:
    """Stops the command and everything it started."""
    if proc.poll() is not None and prepared.container is None:
        return
    if prepared.container is not None:
        subprocess.run([prepared.runtime or "docker", "rm", "-f", prepared.container], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=30, check=False)
    if proc.poll() is not None:
        return
    if platform == "win32":
        taskkill = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "taskkill.exe")
        subprocess.run([taskkill, "/PID", str(proc.pid), "/T", "/F"], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=30, check=False)
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def start(prepared: Prepared, platform: str = sys.platform) -> subprocess.Popen:
    kwargs: dict[str, Any] = {"stdin": subprocess.DEVNULL, "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT,
                              "env": prepared.env, "cwd": prepared.cwd}
    if platform == "win32":
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0)
    else:
        kwargs["start_new_session"] = True  # its own process group, so the whole tree can be stopped
    argv = prepared.argv
    if prepared.container is not None:
        found = shutil.which(argv[0])
        if found is None:
            raise CapabilityError(f"this folder's commands run in a container, and '{argv[0]}' is not on PATH "
                                  "(terminal.containers)", type="SandboxUnavailable", retryable=False)
        argv = [found] + list(argv[1:])
    try:
        return subprocess.Popen(argv, **kwargs)
    except OSError as exc:
        raise CapabilityError(f"the command could not start: {exc}", type="CommandFailed", retryable=False) from None


def drain(proc: subprocess.Popen, output: Output) -> threading.Thread:
    def read() -> None:
        assert proc.stdout is not None
        while chunk := proc.stdout.read1(65536) if hasattr(proc.stdout, "read1") else proc.stdout.read(65536):
            output.add(chunk.decode("utf-8", "replace"))
        output.flush()

    thread = threading.Thread(target=read, daemon=True)
    thread.start()
    return thread


def wait(proc: subprocess.Popen, timeout_s: float) -> bool:
    """True if the command ended by itself within the time."""
    try:
        proc.wait(timeout=timeout_s)
        return True
    except subprocess.TimeoutExpired:
        return False

