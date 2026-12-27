"""Secret values masked wherever the engine keeps text: its log, and what the run store keeps of a run
(step arguments, results and errors, events, approvals). Run history is shown in the app and goes into
backups, which must carry no secrets (docs/backups.md), so a key a server echoes back in an error, or a
password a step prints, is masked before it is written. SECURITY.md, "Secrets and logs".

The secrets are:
- the values of `AEL_KEY_*` (cloud and search keys), `AEL_ACCOUNT_*` (account passwords) and
  `AEL_APIKEY_*` (integration keys), which the desktop app sets from Settings;
- any other environment variable a policy names as a key (`api_key_env`, `web.search.key_env`);
- values the engine registers itself: its API tokens and its store's password.

Values shorter than 8 characters are not masked: they would hide ordinary words. A run's workflow and inputs
are kept as written, since resuming the run executes them.
"""
from __future__ import annotations

import logging
import os
import threading
from typing import Any

PREFIXES = ("AEL_KEY_", "AEL_ACCOUNT_", "AEL_APIKEY_")
MASK = "[redacted]"
MIN_LENGTH = 8

_lock = threading.Lock()
_names: set[str] = set()
_values: set[str] = set()


def register_env(name: str | None) -> None:
    """Mask the value of environment variable `name` too (a key a policy names)."""
    if name:
        with _lock:
            _names.add(name)


def register(value: str | None) -> None:
    """Mask `value` from now on (a token, a password)."""
    if value and len(value) >= MIN_LENGTH:
        with _lock:
            _values.add(value)


def secrets(env: Any = None) -> list[str]:
    """Every value to mask, longest first, so a secret that contains another is masked whole."""
    env = os.environ if env is None else env
    with _lock:
        names, values = set(_names), set(_values)
    found = set(values)
    for name, value in env.items():
        if (name.startswith(PREFIXES) or name in names) and len(value) >= MIN_LENGTH:
            found.add(value)
    return sorted(found, key=len, reverse=True)


def text(value: str, known: list[str] | None = None) -> str:
    for secret in secrets() if known is None else known:
        if secret in value:
            value = value.replace(secret, MASK)
    return value


def value(data: Any, known: list[str] | None = None, _depth: int = 0) -> Any:
    """`data` as JSON will hold it, with secrets masked in every string, keys included. Anything that is not
    JSON becomes its text, as the store's JSON encoding makes it (`default=str`)."""
    known = secrets() if known is None else known
    if not known:
        return data
    if isinstance(data, str):
        return text(data, known)
    if data is None or isinstance(data, (bool, int, float)):
        return data
    if _depth > 200:  # deeper than the run store's values go
        return MASK
    if isinstance(data, dict):
        return {text(k, known) if isinstance(k, str) else k: value(v, known, _depth + 1) for k, v in data.items()}
    if isinstance(data, (list, tuple)):
        return [value(v, known, _depth + 1) for v in data]
    return text(str(data), known)


_installed = False


def install_log_masking() -> None:
    """Mask secrets in every log record of this process, its traceback included, whatever handler writes it."""
    global _installed
    with _lock:
        if _installed:
            return
        _installed = True
    previous = logging.getLogRecordFactory()
    formatter = logging.Formatter()

    def factory(*args: Any, **kwargs: Any) -> logging.LogRecord:
        record = previous(*args, **kwargs)
        known = secrets()
        if not known:
            return record
        try:
            message = record.getMessage()
        except Exception:  # a bad format string: logging reports it when it formats the record
            return record
        masked = text(message, known)
        if masked != message:
            record.msg, record.args = masked, None
        if record.exc_info and not record.exc_text:
            record.exc_text = text(formatter.formatException(record.exc_info), known)
        if record.stack_info:
            record.stack_info = text(record.stack_info, known)
        return record

    logging.setLogRecordFactory(factory)
