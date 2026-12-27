"""Questions for the person in a terminal: `ael run` and `ael resume` answer human.* steps here (ael.person).

The asker prints the question and reads the answer. The engine then checks the answer exactly as it checks one
from the desktop app (`person.check_answer`). A key asked for with human.request_credential is read without
echo, set in this process's environment for this run only, and masked in the log and the run store. It is never
written anywhere.

`answer_from_flags` turns the options of `ael answer` into the answer for a stored question.
"""
from __future__ import annotations

import getpass
import json
import os
import shlex
import sys
from typing import Any, Callable

from . import redact
from .keys import env_name



def _split_paths(raw: str) -> list[str]:
    """Split typed paths on spaces, keeping quoted ones whole.

    On Windows a backslash separates folders, so it is not an escape there; elsewhere
    `My\\ File.txt` (what a dragged-in file becomes) stays one path.
    """
    lex = shlex.shlex(raw, posix=True)
    lex.whitespace_split = True
    if os.name == "nt":
        lex.escape = ""
    return list(lex)

def _out(text: str = "") -> None:
    print(text, file=sys.stderr)


def terminal_asker(policy: Any, read: Callable[[str], str] = input,
                   secret: Callable[[str], str] = getpass.getpass) -> Callable[[dict], dict]:
    """An asker (RunOptions.asker) that asks in the terminal. `read` and `secret` read a line; tests pass their
    own."""

    def ask(request: dict) -> dict:
        cap, args = request["capability"], request["args"]
        kind = cap.split(".", 1)[1]
        _out()
        _out(f"question from {request['node']} ({cap}):")
        text = args.get("question") or args.get("purpose") or ""
        if text:
            _out(f"  {text}")
        if args.get("details"):
            _out(f"  {args['details']}")
        try:
            if kind == "ask":
                if args.get("multiline"):
                    _out("  (end with a line holding a single .)")
                    lines = []
                    while True:
                        line = read("  > " if not lines else "    ")
                        if line.strip() == ".":
                            break
                        lines.append(line)
                    answer = "\n".join(lines)
                else:
                    answer = read("  answer: ")
                return {"decline": True} if not answer.strip() else {"answer": answer}
            if kind == "choose":
                options = args.get("options") or []
                for i, option in enumerate(options, 1):
                    _out(f"  {i}. {option}")
                for _ in range(3):  # a typo asks again, instead of failing the step
                    pick = read("  choose a number (empty declines): ").strip()
                    if not pick:
                        return {"decline": True}
                    if pick.isdigit() and 0 < int(pick) <= len(options):
                        return {"answer": options[int(pick) - 1]}
                    if pick in options:
                        return {"answer": pick}
                    _out(f"  that is not one of them: give a number from 1 to {len(options)}")
                return {"answer": pick}  # still not one of them: the engine refuses it (BadAnswer)
            if kind == "form":
                out: dict[str, Any] = {}
                for f in args.get("fields") or []:
                    label = f.get("label") or f["name"]
                    fkind = f.get("kind") or "text"
                    hint = {"number": " (a number)", "yes_no": " (y/n)", "date": " (YYYY-MM-DD)",
                            "choice": " (" + ", ".join(map(str, f.get("choices") or [])) + ")"}.get(fkind, "")
                    raw = read(f"  {label}{hint}: ").strip()
                    if not raw:
                        out[f["name"]] = None
                    elif fkind == "number":
                        out[f["name"]] = float(raw) if "." in raw else int(raw)
                    elif fkind == "yes_no":
                        out[f["name"]] = raw.lower() in ("y", "yes", "true")
                    else:
                        out[f["name"]] = raw
                return {"answer": out}
            if kind == "request_files":
                if args.get("extensions"):
                    _out(f"  file types: {', '.join(args['extensions'])}")
                raw = read("  file paths, separated by spaces (empty declines): ").strip()
                return {"decline": True} if not raw else {"answer": _split_paths(raw)}
            if kind == "request_folder":
                raw = read("  folder path (empty declines): ").strip()
                if not raw:
                    return {"decline": True}
                write = False
                if args.get("write"):
                    write = read("  may the task write in it? [y/N] ").strip().lower() in ("y", "yes")
                return {"answer": {"path": raw, "write": write}}
            if kind == "request_permission":
                _out(f"  grant {args.get('scope')} on {args.get('resource')} for this run?")
                granted = read("  [y/N] ").strip().lower() in ("y", "yes")
                return {"answer": {"granted": granted}}
            if kind == "request_credential":
                return _credential(args, policy, read, secret)
        except (EOFError, KeyboardInterrupt, ValueError):
            pass
        return {"decline": True}

    return ask


def _credential(args: dict, policy: Any, read: Callable[[str], str], secret: Callable[[str], str]) -> dict:
    name = args.get("key")
    key = (getattr(policy, "keys", None) or {}).get(name)
    _out(f"  the task asks for the {args.get('service') or name} key ({name}), sent only to "
         f"{', '.join(args.get('urls') or [])}")
    if args.get("help_url"):
        _out(f"  where to get one: {args['help_url']}")
    if key is None:
        _out(f"  the policy has no [keys.{name}]: add it to ael.toml with the URLs it may be sent to, "
             f"then set {env_name(str(name))} and resume the run")
        return {"decline": True, "note": f"no [keys.{name}] in the policy"}
    if key.value() is None:
        value = secret(f"  paste the key (not shown; kept in memory for this run only, empty declines): ").strip()
        if not value:
            return {"decline": True}
        redact.register(value)
        os.environ[key.env] = value
    return {"answer": {"key": name}}


def answer_from_flags(question: dict, args: Any) -> tuple[Any, bool, str | None]:
    """(answer, declined, note) from `ael answer`'s options for a stored question. Raises ValueError."""
    if args.decline:
        return None, True, args.note
    if args.json is not None:
        try:
            return json.loads(args.json), False, None
        except ValueError as exc:
            raise ValueError(f"--json is not JSON: {exc}") from None
    kind = question["capability"].split(".", 1)[1]
    given = {"ask": args.text, "choose": args.choice, "request_files": args.files, "request_folder": args.folder,
             "request_permission": True if args.grant else (False if args.deny else None),
             "request_credential": args.key}
    flag = {"ask": "--text", "choose": "--choice", "form": "--json", "request_files": "--files",
            "request_folder": "--folder [--write]", "request_permission": "--grant or --deny",
            "request_credential": "--key NAME"}.get(kind, "--json")
    value = given.get(kind)
    if value is None:
        raise ValueError(f"answer {question['capability']} with {flag}, or --decline")
    if kind == "request_folder":
        return {"path": value, "write": bool(args.write)}, False, None
    if kind == "request_permission":
        return {"granted": value}, False, None
    if kind == "request_credential":
        return {"key": value}, False, None
    return value, False, None


__all__ = ["answer_from_flags", "terminal_asker"]
