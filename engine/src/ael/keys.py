"""API keys the engine adds to requests (docs/decisions/0014, item 2).

`[keys.<name>]` in the policy says where a key may be sent and how:

    [keys.github]
    urls = ["https://api.github.com"]      # URL patterns, as web grants are written
    header = "Authorization"               # default
    prefix = "Bearer "                     # default; "" sends the key alone
    env = "GITHUB_TOKEN"                   # optional: a command may get the key as this variable

The key itself is never in the policy: it is AEL_APIKEY_<NAME> in the engine's environment, which the
desktop app sets from its encrypted store (Settings → API keys). The engine adds the header to an
`http.request` or an MCP request whose URL the key's `urls` cover. A workflow, a run record, a log and
the planner never see the key.

With `env`, a terminal command (terminal.run, process.start) may ask for the key by name (its `keys` input) and
get it as that environment variable (decision 0026, item 4). Such a command always waits for the person, even when
an allow rule covers it, and its approval card names each key and its variable. The value goes into the command's
environment only (never its command line), and is masked in its output, the log and the run store.
"""
from __future__ import annotations

import ipaddress
import os
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from . import redact
from .permissions import URLPattern

NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
HEADER = re.compile(r"^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$")  # an HTTP token (RFC 9110, 5.6.2)
ENV_PREFIX = "AEL_APIKEY_"
ENV_VAR = re.compile(r"^[A-Z_][A-Z0-9_]{1,63}$")
# Variables a key may not be given as: they change what a command runs or how it loads code, or are AEL's own.
RESERVED_VARS = frozenset({"PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "TMPDIR", "TEMP", "TMP", "IFS", "ENV",
                           "BASH_ENV", "PS4", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONSTARTUP",
                           "PYTHONHOME", "PERL5LIB", "PERL5OPT", "RUBYOPT", "RUBYLIB", "JAVA_TOOL_OPTIONS",
                           "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "GIT_DIR", "GIT_SSH_COMMAND",
                           "GIT_EXEC_PATH", "COMSPEC", "SYSTEMROOT", "PATHEXT", "PROMPT_COMMAND", "ZDOTDIR"})
# Headers a key may not replace: they frame the request or route it.
FRAMING = {"host", "content-length", "transfer-encoding", "connection", "te", "upgrade", "keep-alive", "trailer",
           "content-type", "cookie"}


def env_name(name: str) -> str:
    return ENV_PREFIX + re.sub(r"[^A-Z0-9]", "_", name.upper())


@dataclass(frozen=True)
class ApiKey:
    name: str
    urls: tuple[str, ...]
    header: str = "Authorization"
    prefix: str = "Bearer "
    command_env: str | None = None  # the variable a command may get the key as (`env` in the policy)

    @property
    def env(self) -> str:
        return env_name(self.name)

    def secret(self) -> str | None:
        """The key itself (for a command's environment), or None when the app has not set it."""
        secret = os.environ.get(self.env, "")
        redact.register(secret)
        return secret or None

    def covers(self, url: str) -> bool:
        return any(URLPattern.parse(u).matches(url) for u in self.urls)

    def value(self) -> str | None:
        """The header's value, or None when the app has not set the key."""
        secret = os.environ.get(self.env, "")
        redact.register(secret)  # masked in the log and the run store
        return f"{self.prefix}{secret}" if secret else None

    def to_dict(self) -> dict:
        return {"name": self.name, "urls": list(self.urls), "header": self.header, "prefix": self.prefix,
                "env": self.command_env, "set": bool(os.environ.get(self.env))}


def parse_keys(data: object, where: str) -> dict[str, ApiKey]:
    if not isinstance(data, dict):
        raise ValueError(f"{where}: [keys] must be a table of keys")
    out: dict[str, ApiKey] = {}
    for name, table in data.items():
        at = f"{where}: keys.{name}"
        if not NAME.fullmatch(str(name)):
            raise ValueError(f"{at}: a key's name is lower-case letters, digits, - and _, at most 32")
        if not isinstance(table, dict):
            raise ValueError(f"{at} must be a table")
        unknown = set(table) - {"urls", "header", "prefix", "env"}
        if unknown:
            raise ValueError(f"{at}: unknown keys {', '.join(sorted(unknown))}")
        urls = table.get("urls")
        if not isinstance(urls, list) or not urls or not all(isinstance(u, str) and u.strip() for u in urls):
            raise ValueError(f"{at}: urls must list where the key may be sent")
        for u in urls:
            host = URLPattern.parse(u).host.split(":")[0]
            if not host or "*" in host.removeprefix("*.") or host.startswith("*.") and host.count(".") < 2:
                raise ValueError(f"{at}: {u!r} must name a host (or *.example.com); a key goes only where you say")
        header = table.get("header", "Authorization")
        if not isinstance(header, str) or not HEADER.fullmatch(header) or header.lower() in FRAMING \
                or header.lower().startswith("proxy-"):
            raise ValueError(f"{at}: header must be an HTTP header name, not one that frames or routes the request")
        prefix = table.get("prefix", "Bearer ")
        if not isinstance(prefix, str) or len(prefix) > 64 or any(c in prefix for c in "\r\n\0"):
            raise ValueError(f"{at}: prefix must be one short line")
        env = table.get("env")
        if env is not None and (not isinstance(env, str) or not ENV_VAR.fullmatch(env) or env in RESERVED_VARS
                                or env.startswith(("AEL_", "LD_", "DYLD_", "BASH_FUNC_"))):
            raise ValueError(f"{at}: env must be an upper-case variable name (A-Z, 0-9, _), not PATH, HOME, LD_* "
                             "or another that changes what a command runs, and not AEL_*")
        out[name] = ApiKey(name, tuple(u.strip() for u in urls), header, prefix, env)
    return out


def for_command(keys: dict[str, ApiKey], names: object) -> list[ApiKey]:
    """The keys a command asks for by name (its `keys` input), each one the person lets commands have."""
    if names is None:
        return []
    if not isinstance(names, list) or not all(isinstance(n, str) for n in names) or len(names) > 8:
        raise ValueError("keys must list at most 8 key names")
    out = []
    for name in dict.fromkeys(names):
        key = keys.get(name)
        if key is None:
            raise LookupError(f"there is no key {name!r} in the policy's [keys]")
        if not key.command_env:
            raise PermissionError(f"the key {name!r} is not given to commands: in Settings → API keys, say which "
                                  "variable a command gets it as")
        out.append(key)
    if len({k.command_env for k in out}) < len(out):
        raise ValueError("two of these keys go in the same variable")
    return out


def loopback(host: str) -> bool:
    host = host.strip("[]").lower()
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def pick(keys: dict[str, ApiKey], url: str, named: str | None) -> ApiKey | None:
    """The key for a request to `url`: the one named, which must cover it; else the only one that covers it.

    A key goes over https only, or plain http to this computer (a key on the wire in the clear is a key
    anyone on the network has)."""
    if named is not None:
        key = keys.get(named)
        if key is None:
            raise LookupError(f"there is no key {named!r} in the policy's [keys]")
        if not key.covers(url):
            raise PermissionError(f"the key {named!r} may not be sent to this address (its urls do not cover it)")
    else:
        covering = [k for k in keys.values() if k.covers(url)]
        if len(covering) > 1:
            raise LookupError(f"keys {', '.join(sorted(k.name for k in covering))} all cover this address: name "
                              "one with `key`")
        key = covering[0] if covering else None
    if key is not None:
        parts = urlsplit(url)
        if parts.scheme != "https" and not loopback(parts.hostname or ""):
            raise PermissionError(f"the key {key.name!r} is sent over https only (or to this computer), not to "
                                  f"{parts.scheme}://{parts.hostname}")
    return key
