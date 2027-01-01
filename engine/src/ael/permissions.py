"""Effective permissions at run time.

A PermissionSet maps each scope to the resources it covers. Filesystem scopes
(and the coding agent's `workspace.*`, `terminal.run` and `git.commit`) hold
directories or files: a path is covered when it is, or lies under, one of
them. Paths are normalised with `os.path.realpath`, so `..` and symbolic links
cannot escape a granted directory. Web scopes (`web.*`) hold URL patterns:

    example.com                 that host, http or https, any path
    *.example.com               any subdomain of example.com (not example.com itself)
    https://example.com/docs    that scheme and host, and paths under /docs

Memory scopes (`memory.*`) hold collection names, and table scopes (`table.*`)
table names; an entry ending in `*` covers the names that start with what
precedes it: `agent.*` covers every agent's memory. `computer.control` holds app names (a bundle id, an executable
or an X11 window class), compared without case. Other scopes hold plain
strings. In every scope, `*` covers everything.

Permissions only ever shrink: the policy grants the most, a workflow narrows
it, and a sub-workflow or agent narrows it again (intersection).
"""
from __future__ import annotations

import os
from typing import Iterable, NamedTuple
from urllib.parse import urlsplit

ANY = "*"


PATH_SCOPES = ("filesystem", "workspace", "terminal", "git")


def is_path_scope(scope: str) -> bool:
    """Scopes whose grants are folders and files: filesystem.*, and the coding agent's workspace.*,
    terminal.run and git.commit."""
    return scope.split(".")[0] in PATH_SCOPES


def is_url_scope(scope: str) -> bool:
    return scope.split(".")[0] == "web"


def is_name_scope(scope: str) -> bool:
    """Scopes whose grants are names with optional prefix patterns: memory.read and memory.write, table.read and
    table.write."""
    return scope.split(".")[0] in ("memory", "table")


def is_app_scope(scope: str) -> bool:
    """computer.control: app names, compared without case (Mail, com.apple.mail, OUTLOOK.EXE)."""
    return scope == "computer.control"


def name_covers(pattern: str, name: str) -> bool:
    """`agent.*` covers `agent.x` and the narrower pattern `agent.x*`; a plain name covers only itself."""
    return name.startswith(pattern[:-1]) if pattern.endswith("*") else name == pattern


class URLPattern(NamedTuple):
    scheme: str | None  # None: http or https
    host: str  # lower case; "*.example.com" for subdomains
    path: str  # prefix, "/" for any

    @classmethod
    def parse(cls, text: str) -> "URLPattern":
        text = text.strip()
        if "://" not in text:
            host, _, rest = text.partition("/")
            return cls(None, host.lower().rstrip("."), "/" + rest if rest else "/")
        parts = urlsplit(text)
        host = (parts.hostname or "").rstrip(".")
        if parts.port and parts.port != {"http": 80, "https": 443}.get(parts.scheme):
            host = f"{host}:{parts.port}"
        return cls(parts.scheme.lower(), host, parts.path or "/")

    def matches(self, url: str) -> bool:
        try:
            parts = urlsplit(url)
            port = parts.port
        except ValueError:
            return False
        if parts.scheme not in ("http", "https") or (self.scheme and parts.scheme != self.scheme):
            return False
        host = (parts.hostname or "").rstrip(".")
        if port and port != {"http": 80, "https": 443}[parts.scheme]:
            host = f"{host}:{port}"
        if not _host_in(host, self.host):
            return False
        return _path_in(parts.path or "/", self.path)

    def covers(self, other: "URLPattern") -> bool:
        """Every URL `other` matches is matched by this pattern."""
        if self.scheme and other.scheme != self.scheme:
            return False
        if other.host.startswith("*."):  # a set of hosts: only a wildcard that contains all of them covers it
            hosts = self.host.startswith("*.") and other.host[1:].endswith(self.host[1:])
        else:
            hosts = _host_in(other.host, self.host)
        return hosts and _path_in(other.path, self.path)


def _host_in(host: str, pattern: str) -> bool:
    if pattern.startswith("*."):
        return host.endswith(pattern[1:]) and host != pattern[2:]
    return host == pattern


def _path_in(path: str, prefix: str) -> bool:
    if prefix in ("", "/"):
        return True
    prefix = prefix.rstrip("/")
    return path == prefix or path.startswith(prefix + "/")


def normalize(path: str, base: str) -> str:
    path = os.path.expanduser(str(path))
    if not os.path.isabs(path):
        path = os.path.join(base, path)
    return os.path.realpath(path)


def within(path: str, root: str) -> bool:
    if root == os.sep:
        return True
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


class PermissionSet:
    def __init__(self, grants: dict[str, Iterable[str]] | None = None):
        self.grants: dict[str, list[str]] = {k: sorted(set(v)) for k, v in (grants or {}).items() if v}

    @classmethod
    def from_values(cls, raw: dict[str, Iterable[str]], base: str) -> "PermissionSet":
        """Grants written by people (policy file or workflow): normalise paths against `base`."""
        out: dict[str, list[str]] = {}
        for scope, values in raw.items():
            if is_app_scope(scope):
                out[scope] = [v.lower() for v in values]
                continue
            out[scope] = [v if (v == ANY or not is_path_scope(scope)) else normalize(v, base) for v in values]
        return cls(out)

    @classmethod
    def everything(cls, scopes: Iterable[str]) -> "PermissionSet":
        return cls({s: [os.sep if is_path_scope(s) else ANY] for s in scopes})

    def has(self, scope: str) -> bool:
        return bool(self.grants.get(scope))

    def allows(self, scope: str, resource: str | None, base: str) -> bool:
        granted = self.grants.get(scope, [])
        if not granted:
            return False
        if resource is None:
            return True
        if ANY in granted:
            return True
        if is_path_scope(scope):
            path = normalize(resource, base)
            return any(within(path, root) for root in granted)
        if is_url_scope(scope):
            return any(URLPattern.parse(g).matches(str(resource)) for g in granted)
        if is_name_scope(scope):  # a resource is a name, never a pattern: `*` in it is only a character
            return any(name_covers(g, str(resource)) for g in granted)
        if is_app_scope(scope):
            return str(resource).lower() in {g.lower() for g in granted}
        return str(resource) in granted

    def intersect(self, other: "PermissionSet") -> "PermissionSet":
        out: dict[str, list[str]] = {}
        for scope in set(self.grants) & set(other.grants):
            mine, theirs = self.grants[scope], other.grants[scope]
            if ANY in mine:
                out[scope] = list(theirs)
                continue
            if ANY in theirs:
                out[scope] = list(mine)
                continue
            if is_path_scope(scope):
                keep = set()
                for a in mine:
                    for b in theirs:
                        if within(a, b):
                            keep.add(a)
                        elif within(b, a):
                            keep.add(b)
                out[scope] = sorted(keep)
            elif is_url_scope(scope):
                keep = set()
                for a in mine:
                    for b in theirs:
                        pa, pb = URLPattern.parse(a), URLPattern.parse(b)
                        if pb.covers(pa):
                            keep.add(a)
                        elif pa.covers(pb):
                            keep.add(b)
                out[scope] = sorted(keep)
            elif is_name_scope(scope):
                keep = set()
                for a in mine:
                    for b in theirs:
                        if name_covers(b, a):
                            keep.add(a)
                        elif name_covers(a, b):
                            keep.add(b)
                out[scope] = sorted(keep)
            else:
                out[scope] = sorted(set(mine) & set(theirs))
        return PermissionSet(out)

    def union(self, other: "PermissionSet") -> "PermissionSet":
        """Both sets' grants: only for what the person grants a task while it runs (ael.person), never to widen
        what a workflow declares."""
        out = {k: list(v) for k, v in self.grants.items()}
        for scope, values in other.grants.items():
            out[scope] = sorted(set(out.get(scope, [])) | set(values))
        return PermissionSet(out)

    def describe(self, scope: str) -> str:
        granted = self.grants.get(scope)
        return ", ".join(granted) if granted else "nothing"

    def near(self, scope: str, resource: str | None, base: str) -> str | None:
        """For a path this set does not allow: the one granted path it may have been meant as, when the two differ
        only in the folders before it. A granted file with its name, or a granted folder with the name of the one it
        is in: a local model wrote a task's long path with one of its folders left out (decision 0030)."""
        if not is_path_scope(scope) or not isinstance(resource, str) or not resource:
            return None
        path = normalize(resource, base)
        name, folder = os.path.basename(path), os.path.basename(os.path.dirname(path))
        found = set()
        for root in self.grants.get(scope, []):
            if root == ANY or root == os.sep:
                continue
            if os.path.basename(root) == name and root != path:
                found.add(root)
            elif folder and os.path.basename(root) == folder and os.path.dirname(path) != root:
                found.add(os.path.join(root, name))
        return found.pop() if len(found) == 1 else None

    def to_dict(self) -> dict[str, list[str]]:
        return dict(sorted(self.grants.items()))
