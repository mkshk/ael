"""The person in the loop (human.*): what a run may ask, what counts as an answer, and what an answer grants.

A run that calls a human.* capability asks the person and waits: the question is stored with the run
(Store.ask), the run pauses as "waiting for you", and it resumes from its checkpoint once the person answers
(Store.answer). Answers come only from the person: through `ael serve` with the user-presence token that the
desktop app's main process holds, or at the terminal (`ael answer`, or an interactive `ael run`). Model output
can never answer a question.

What the person gives is checked here, on the engine's side, before it is stored:

- human.request_files and human.request_folder: the paths must exist. Each file the person gives may then be
  read by this run (filesystem.read on that file); a folder may be read, and written only if the call asked to
  write and the person agreed. A folder given for code (the call asked for `code` and the person agreed) gets
  the coding agent's scopes too (policy.WORKSPACE_SCOPES: the code, git and command tools, each change and
  command still approved under D9), and not filesystem.write: so every write in it is one the person reviews.
- human.request_permission: one scope on one resource. Never linkedin.post, never computer use (it has its own
  session approval), never a LinkedIn address (decision 0015: no automation on LinkedIn).
- human.request_credential: the key's value never passes through here. The person saves it in the app's key
  store (Settings → API keys, which restarts the engine with it); the answer only says which key, and the
  engine checks that the key is set and may go to every URL the card named. The run may then call those URLs
  (web.request), and http.request adds the key itself.

These grants belong to one run, are made by the person, and are the only way a run's permissions grow while it
runs (docs/SECURITY.md).
"""
from __future__ import annotations

import os
import re
from datetime import date
from pathlib import Path
from typing import Any

from .permissions import PermissionSet, URLPattern, is_path_scope, is_url_scope, normalize
from .policy import WORKSPACE_SCOPES

CAPABILITIES = ("human.ask", "human.form", "human.choose", "human.request_files", "human.request_folder",
                "human.request_permission", "human.request_credential")
FIELD_KINDS = ("text", "long_text", "number", "yes_no", "date", "choice")
MAX_TEXT = 20_000  # characters of a free-text answer
MAX_FIELDS = 12
MAX_OPTIONS = 12
MAX_FILES = 100
NOT_GRANTABLE = {"linkedin.post": "LinkedIn posts are never automated (decision 0015)",
                 "computer.control": "computer use is approved through its own session"}
FIELD_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,40}$")


class AnswerError(ValueError):
    """The answer does not fit the question; the message says why, for the person."""


def is_person(name: str) -> bool:
    return name in CAPABILITIES


def check_request(capability: str, args: dict) -> None:
    """Problems with the question itself (the caller's arguments), before anyone is asked."""
    if capability == "human.choose":
        options = args.get("options") or []
        if not 2 <= len(options) <= MAX_OPTIONS or len(set(options)) != len(options):
            raise AnswerError(f"human.choose needs 2 to {MAX_OPTIONS} different options")
    elif capability == "human.form":
        fields = args.get("fields") or []
        if not 1 <= len(fields) <= MAX_FIELDS:
            raise AnswerError(f"human.form needs 1 to {MAX_FIELDS} fields")
        names = [f.get("name") for f in fields]
        if len(set(names)) != len(names):
            raise AnswerError("human.form: two fields have the same name")
        for f in fields:
            if not FIELD_NAME.fullmatch(str(f.get("name") or "")):
                raise AnswerError(f"human.form: {f.get('name')!r} is not a field name (letters, digits and _)")
            kind = f.get("kind") or "text"
            if kind not in FIELD_KINDS:
                raise AnswerError(f"human.form: field {f['name']} has kind {kind!r}; kinds are {', '.join(FIELD_KINDS)}")
            if kind == "choice" and not 2 <= len(f.get("choices") or []) <= MAX_OPTIONS:
                raise AnswerError(f"human.form: the choice field {f['name']} needs 2 to {MAX_OPTIONS} choices")
    elif capability == "human.request_permission":
        scope = str(args.get("scope") or "")
        if scope in NOT_GRANTABLE:
            raise AnswerError(f"{scope} cannot be asked for: {NOT_GRANTABLE[scope]}")
    elif capability == "human.request_credential":
        from .keys import NAME

        if not NAME.fullmatch(str(args.get("key") or "")):
            raise AnswerError("human.request_credential: key must be lower-case letters, digits, - and _ (at most 32)")
        urls = args.get("urls") or []
        if not urls:
            raise AnswerError("human.request_credential: name the URLs the key may be sent to")
        for u in urls:
            _check_url(u)
    elif capability == "human.request_files" and not 1 <= int(args.get("max_files") or 1) <= MAX_FILES:
        raise AnswerError(f"human.request_files: max_files must be between 1 and {MAX_FILES}")


def check_answer(capability: str, args: dict, answer: Any, *, base: str, policy: Any = None,
                 scopes: set[str] | None = None) -> tuple[Any, PermissionSet]:
    """The step's result for this answer, and what it grants the run. Raises AnswerError."""
    if capability == "human.ask":
        if not isinstance(answer, str) or not answer.strip():
            raise AnswerError("the answer is empty")
        if len(answer) > MAX_TEXT:
            raise AnswerError(f"the answer has {len(answer)} characters; at most {MAX_TEXT}")
        return answer, PermissionSet()
    if capability == "human.choose":
        if answer not in (args.get("options") or []):
            raise AnswerError("the answer must be one of the options: " + ", ".join(map(str, args.get("options") or [])))
        return answer, PermissionSet()
    if capability == "human.form":
        return _form(args.get("fields") or [], answer), PermissionSet()
    if capability == "human.request_files":
        value = _files(args, answer, base)
    elif capability == "human.request_folder":
        value = _folder(args, answer, base)
    elif capability == "human.request_permission":
        value, args = _permission(args, answer, base, scopes)
    elif capability == "human.request_credential":
        value = _credential(args, answer, policy)
    else:
        raise AnswerError(f"{capability} is not a question for the person")
    return value, grants_of(capability, args, value)


MAX_FOLDERS = 10  # folders attached to one request
# The scopes an answer to each question can grant (grants_of); human.request_permission grants the one it names.
ASK_GRANTS = {"human.request_files": ("filesystem.read",),
              "human.request_folder": ("filesystem.read", "filesystem.write", *WORKSPACE_SCOPES),
              "human.request_credential": ("web.request",)}


def start_grants(attached: Any, base: str) -> tuple[dict, PermissionSet]:
    """What the person attached to a request in the app (`{"files": [path, ...], "folders": [{"path", "write",
    "code"}]}`), checked as answers to human.request_files and human.request_folder are, and what it grants the run:
    read on each file and folder, write on a folder only when the person chose it, the coding agent's scopes on a
    folder given for code. (The attached form, normalised; the grants.) Raises AnswerError."""
    if not isinstance(attached, dict) or set(attached) - {"files", "folders"}:
        raise AnswerError("grants: give files and folders only")
    files, folders = attached.get("files") or [], attached.get("folders") or []
    if not isinstance(files, list) or not isinstance(folders, list):
        raise AnswerError("grants: files and folders are lists")
    if len(folders) > MAX_FOLDERS:
        raise AnswerError(f"grants: at most {MAX_FOLDERS} folders")
    picked = _files({"max_files": MAX_FILES}, files, base) if files else []
    given = []
    for f in folders:
        raw = f if isinstance(f, str) else (f or {}).get("path")
        code = isinstance(f, dict) and f.get("code") is True
        write = isinstance(f, dict) and f.get("write") is True and not code
        given.append(_folder({"write": write, "code": code}, {"path": raw, "write": write, "code": code}, base))
    normalised = {"files": [f["path"] for f in picked], "folders": given}
    return normalised, start_grant_set(normalised)


def start_grant_set(normalised: dict) -> PermissionSet:
    """The grants of attachments already checked (start_grants), as stored with the run: a resumed run gets
    them back even if a file has gone since (its read then fails as any read of a missing file does)."""
    files = [str(p) for p in normalised.get("files") or []]
    grants = PermissionSet({"filesystem.read": files}) if files else PermissionSet()
    for folder in normalised.get("folders") or []:
        given = {"path": str(folder["path"]), "write": bool(folder.get("write")), "code": bool(folder.get("code"))}
        grants = grants.union(grants_of("human.request_folder", {"write": given["write"], "code": given["code"]},
                                        given))
    return grants


def grants_of(capability: str, args: dict, value: Any) -> PermissionSet:
    """What an accepted answer grants the run: the same for a stored answer as when it was given."""
    if capability == "human.request_files":
        return PermissionSet({"filesystem.read": [f["path"] for f in value or []]})
    if capability == "human.request_folder" and isinstance(value, dict):
        grants = {"filesystem.read": [value["path"]]}
        if value.get("code"):  # the coding agent's scopes; its writes go through the D9 tools, never filesystem.*
            grants.update({scope: [value["path"]] for scope in WORKSPACE_SCOPES})
        elif value.get("write"):
            grants["filesystem.write"] = [value["path"]]
        return PermissionSet(grants)
    if capability == "human.request_permission" and value is True:
        return PermissionSet({str(args["scope"]): [str(args["resource"])]})
    if capability == "human.request_credential" and isinstance(value, dict) and value.get("set"):
        return PermissionSet({"web.request": list(args.get("urls") or [])})
    return PermissionSet()


def _form(fields: list[dict], answer: Any) -> dict:
    if not isinstance(answer, dict):
        raise AnswerError("a form's answer maps each field's name to its value")
    names = {f["name"] for f in fields}
    unknown = sorted(set(answer) - names)
    if unknown:
        raise AnswerError(f"the form has no field {', '.join(unknown)}")
    out: dict[str, Any] = {}
    for f in fields:
        name, kind = f["name"], f.get("kind") or "text"
        value = answer.get(name)
        if value is None or value == "":
            if f.get("required", True):
                raise AnswerError(f"{f.get('label') or name} needs an answer")
            out[name] = None
            continue
        if kind in ("text", "long_text"):
            ok = isinstance(value, str) and len(value) <= MAX_TEXT
        elif kind == "number":
            ok = isinstance(value, (int, float)) and not isinstance(value, bool)
        elif kind == "yes_no":
            ok = isinstance(value, bool)
        elif kind == "date":
            ok = isinstance(value, str) and _is_date(value)
        else:  # choice
            ok = value in (f.get("choices") or [])
        if not ok:
            what = {"number": "a number", "yes_no": "yes or no", "date": "a date (YYYY-MM-DD)",
                    "choice": "one of " + ", ".join(map(str, f.get("choices") or []))}.get(kind, "text")
            raise AnswerError(f"{f.get('label') or name} must be {what}")
        out[name] = value
    return out


def _is_date(text: str) -> bool:
    try:
        date.fromisoformat(text)
    except ValueError:
        return False
    return len(text) == 10


def _files(args: dict, answer: Any, base: str) -> list[dict]:
    paths = [answer] if isinstance(answer, str) else answer
    if not isinstance(paths, list) or not paths or not all(isinstance(p, str) and p for p in paths):
        raise AnswerError("give one or more files")
    limit = int(args.get("max_files") or 20)
    if len(paths) > limit:
        raise AnswerError(f"at most {limit} file{'s' if limit != 1 else ''}")
    extensions = {e.lower().lstrip(".") for e in (args.get("extensions") or [])}
    out, seen = [], set()
    for raw in paths:
        path = normalize(raw, base)
        if path in seen:
            continue
        seen.add(path)
        if not os.path.isfile(path):
            raise AnswerError(f"{raw} is not a file")
        if extensions and Path(path).suffix.lower().lstrip(".") not in extensions:
            raise AnswerError(f"{Path(path).name} is not one of the file types asked for ({', '.join(sorted(extensions))})")
        out.append({"path": path, "name": Path(path).name, "size": os.path.getsize(path)})
    return out


def _folder(args: dict, answer: Any, base: str) -> dict:
    raw, write = (answer, bool(args.get("write"))) if isinstance(answer, str) else (
        (answer or {}).get("path"), bool((answer or {}).get("write", args.get("write"))))
    code = bool(args.get("code")) and (isinstance(answer, str) or bool((answer or {}).get("code", True)))
    if not isinstance(raw, str) or not raw:
        raise AnswerError("give a folder")
    path = normalize(raw, base)
    if not os.path.isdir(path):
        raise AnswerError(f"{raw} is not a folder")
    if Path(path).parent == Path(path):
        raise AnswerError("a whole drive cannot be given; pick a folder on it")
    write = write and bool(args.get("write"))  # only what the call asked for
    if code:
        if Path(path) == Path.home():
            raise AnswerError("your whole home folder cannot be given for code; pick the project's folder")
        return {"path": path, "write": False, "code": True}
    return {"path": path, "write": write}


def _check_url(pattern: str) -> URLPattern:
    try:
        parsed = URLPattern.parse(str(pattern))
    except ValueError as exc:
        raise AnswerError(f"{pattern!r} is not a URL pattern: {exc}") from None
    host = parsed.host.split(":")[0].lower()
    if not host or host in ("*", "*.*"):
        raise AnswerError(f"{pattern!r} must name a host")
    if host == "linkedin.com" or host.endswith(".linkedin.com"):
        raise AnswerError("LinkedIn is never automated (decision 0015)")
    return parsed


def _permission(args: dict, answer: Any, base: str, scopes: set[str] | None) -> tuple[bool, dict]:
    """(granted, the arguments with the resource normalised)."""
    granted = answer.get("granted") if isinstance(answer, dict) else answer
    if not isinstance(granted, bool):
        raise AnswerError("answer granted: true or false")
    if not granted:
        return False, args
    scope, resource = str(args.get("scope") or ""), str(args.get("resource") or "")
    if scope in NOT_GRANTABLE:
        raise AnswerError(f"{scope} cannot be granted here: {NOT_GRANTABLE[scope]}")
    if scopes is not None and scope not in scopes:
        raise AnswerError(f"{scope} is not a permission scope")
    if not resource or resource == "*":
        raise AnswerError("a permission is granted on one resource, not on everything")
    if is_path_scope(scope):
        resource = normalize(resource, base)
        if Path(resource).parent == Path(resource):
            raise AnswerError("a whole drive cannot be granted")
    elif is_url_scope(scope):
        _check_url(resource)
    return True, {**args, "resource": resource}


def _credential(args: dict, answer: Any, policy: Any) -> dict:
    name = answer.get("key") if isinstance(answer, dict) else answer
    if name != args.get("key"):
        raise AnswerError(f"answer with the key the card asked for: {args.get('key')}")
    key = (getattr(policy, "keys", None) or {}).get(name)
    if key is None:
        raise AnswerError(f"there is no key {name} in the policy yet: save it in Settings → API keys first")
    if key.value() is None:
        raise AnswerError(f"the key {name} has no value in this engine yet: save it in Settings → API keys")
    for want in args.get("urls") or []:
        target = _check_url(want)
        if not any(URLPattern.parse(u).covers(target) for u in key.urls):
            raise AnswerError(f"the key {name} may not be sent to {want}: add it to the key's URLs in Settings")
    return {"key": name, "set": True}


def summary(capability: str, args: dict) -> dict:
    """What the person is shown, without long values (the request is stored and sent to the app)."""
    keep = {k: v for k, v in args.items() if v is not None}
    for k, v in keep.items():
        if isinstance(v, str) and len(v) > 2000:
            keep[k] = v[:2000] + "…"
    return {"capability": capability, "kind": capability.split(".", 1)[1], **keep}
