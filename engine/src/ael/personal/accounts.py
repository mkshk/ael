"""`[accounts.*]` and `[mail]`: the person's accounts and the rules for sending (docs/decisions/0013)."""
from __future__ import annotations

import ipaddress
import os
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from .. import redact
from ..runtime.errors import CapabilityError, PermissionDenied

NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
KINDS = {
    "imap": ("mail",),
    "caldav": ("calendar",),
    "carddav": ("contacts",),
    # "organize": labels and moving mail, which needs Gmail's gmail.modify (decision 0015, item 10)
    "google": ("mail", "organize", "calendar", "contacts"),
    "microsoft": ("mail", "calendar", "contacts"),
    "local": ("calendar", "contacts", "notes"),
}
SERVICES = ("mail", "calendar", "contacts", "notes")
KEYS = {
    "imap": {"kind", "address", "display_name", "username", "secret_env", "imap_host", "imap_port", "smtp_host",
             "smtp_port", "drafts", "sent", "archive", "spam", "trash"},
    "caldav": {"kind", "url", "username", "secret_env"},
    "carddav": {"kind", "url", "username", "secret_env"},
    "google": {"kind", "address", "display_name", "services", "api_url"},
    "microsoft": {"kind", "address", "display_name", "services", "api_url"},
    "local": {"kind", "calendar", "contacts", "notes"},
}
MAIL_KEYS = {"daily_limit", "postal_address", "unsubscribe"}
DEFAULT_UNSUBSCRIBE = "To stop these emails, reply with \"unsubscribe\"."
EMAIL = re.compile(r"^[^@\s<>\"',;]+@[^@\s<>\"',;]+\.[^@\s<>\"',;]+$")


def secret_env(name: str) -> str:
    return "AEL_ACCOUNT_" + re.sub(r"[^A-Z0-9]", "_", name.upper())


def is_loopback(host: str) -> bool:
    host = host.strip("[]").lower()
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def check_address(value: str, where: str) -> str:
    value = value.strip()
    if not EMAIL.fullmatch(value) or len(value) > 254:
        raise ValueError(f"{where}: {value!r} is not an email address")
    return value


@dataclass(frozen=True)
class Account:
    name: str
    kind: str
    services: tuple[str, ...]
    settings: dict = field(default_factory=dict)

    def get(self, key: str, default: Any = None) -> Any:
        return self.settings.get(key, default)

    @property
    def address(self) -> str | None:
        return self.settings.get("address")

    def secret(self) -> str:
        """The account's password, from its environment variable."""
        env = self.settings.get("secret_env") or secret_env(self.name)
        value = os.environ.get(env)
        redact.register(value)  # masked in the log and the run store
        if not value:
            raise CapabilityError(f"account {self.name}: no password: set {env} (the desktop app keeps it in "
                                  "Settings → Accounts)", type="AccountNotReady", retryable=False)
        return value

    def describe(self) -> str:
        where = (self.settings.get("imap_host") or self.settings.get("url") or self.settings.get("address")
                 or ", ".join(f"{s} in {self.settings[s]}" for s in ("calendar", "contacts", "notes")
                              if s in self.settings))
        return f"account {self.name}: {self.kind} ({', '.join(self.services)}){f', {where}' if where else ''}"


def _host(value: Any, where: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9.-]{1,253}|\[[0-9a-fA-F:.]+\]", value.strip()):
        raise ValueError(f"{where} must be a host name")
    return value.strip().lower()


def _port(value: Any, where: str, allowed: tuple[int, ...]) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 65535:
        raise ValueError(f"{where} must be a port number")
    return value


def _url(value: Any, where: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{where} must be a URL")
    parts = urlsplit(value.strip())
    if parts.scheme not in ("https", "http") or not parts.hostname or parts.username or parts.password:
        raise ValueError(f"{where} must be an https:// URL without a user name or password in it")
    if parts.scheme == "http" and not is_loopback(parts.hostname):
        raise ValueError(f"{where}: plain http is allowed only to this computer (loopback); use https")
    return value.strip()


def parse_account(name: str, data: Any, where: str, base: str | None) -> Account:
    at = f"{where}: accounts.{name}"
    if not NAME.fullmatch(name):
        raise ValueError(f"{at}: an account name is 1 to 32 lower-case letters, digits, '-' or '_'")
    if not isinstance(data, dict):
        raise ValueError(f"{at} must be a table")
    kind = data.get("kind")
    if kind not in KINDS:
        raise ValueError(f"{at}.kind must be one of {', '.join(KINDS)}")
    unknown = set(data) - KEYS[kind]
    if unknown:
        raise ValueError(f"{at}: unknown keys for kind {kind}: {', '.join(sorted(unknown))}")
    out: dict[str, Any] = {}
    for key in ("address",):
        if key in data:
            out[key] = check_address(str(data[key]), f"{at}.{key}")
    for key in ("display_name", "username", "drafts", "sent", "archive", "spam", "trash"):
        if key in data:
            if not isinstance(data[key], str) or not data[key].strip() or len(data[key]) > 200:
                raise ValueError(f"{at}.{key} must be a short string")
            out[key] = data[key].strip()
    if "secret_env" in data:
        if not isinstance(data["secret_env"], str) or not re.fullmatch(r"[A-Z_][A-Z0-9_]{0,63}", data["secret_env"]):
            raise ValueError(f"{at}.secret_env must be an environment variable name")
        out["secret_env"] = data["secret_env"]
    services: tuple[str, ...] = KINDS[kind]
    if kind == "imap":
        if "address" not in out:
            raise ValueError(f"{at}.address is needed: it is what mail is sent from")
        out["imap_host"] = _host(data.get("imap_host"), f"{at}.imap_host")
        out["imap_port"] = _port(data.get("imap_port", 993), f"{at}.imap_port", (993, 143))
        if "smtp_host" in data:
            out["smtp_host"] = _host(data["smtp_host"], f"{at}.smtp_host")
            out["smtp_port"] = _port(data.get("smtp_port", 465), f"{at}.smtp_port", (465, 587))
        out.setdefault("username", out["address"])
    elif kind in ("caldav", "carddav"):
        out["url"] = _url(data.get("url"), f"{at}.url")
        if "username" not in out:
            raise ValueError(f"{at}.username is needed")
    elif kind in ("google", "microsoft"):
        if "address" not in out:
            raise ValueError(f"{at}.address is needed")
        # "organize" (Gmail's permission to change mail, for mail.label and mail.move) only when chosen
        chosen = data.get("services", [s for s in KINDS[kind] if s != "organize"])
        if not isinstance(chosen, list) or not chosen or any(s not in KINDS[kind] for s in chosen):
            raise ValueError(f"{at}.services must list some of {', '.join(KINDS[kind])}")
        services = tuple(s for s in KINDS[kind] if s in chosen)
        if "api_url" in data:  # tests and local bridges only: the provider's API at another address
            out["api_url"] = _url(data["api_url"], f"{at}.api_url").rstrip("/")
            if not is_loopback(urlsplit(out["api_url"]).hostname or ""):
                raise ValueError(f"{at}.api_url may only point at this computer (loopback)")
    elif kind == "local":
        found = []
        for key in ("calendar", "contacts", "notes"):
            if key in data:
                if not isinstance(data[key], str) or not data[key].strip():
                    raise ValueError(f"{at}.{key} must be a path")
                path = os.path.expanduser(data[key].strip())
                if not os.path.isabs(path):
                    path = os.path.join(base or os.getcwd(), path)
                out[key] = os.path.normpath(path)
                found.append(key)
        if not found:
            raise ValueError(f"{at}: a local account names a calendar, contacts or notes path")
        services = tuple(found)
    return Account(name, kind, services, out)


@dataclass
class MailConfig:
    daily_limit: int = 20
    postal_address: str | None = None
    unsubscribe: str = DEFAULT_UNSUBSCRIBE

    @classmethod
    def from_dict(cls, data: Any, where: str) -> "MailConfig":
        if not isinstance(data, dict):
            raise ValueError(f"{where}: [mail] must be a table")
        unknown = set(data) - MAIL_KEYS
        if unknown:
            raise ValueError(f"{where}: unknown [mail] keys {', '.join(sorted(unknown))}")
        out = cls()
        if "daily_limit" in data:
            v = data["daily_limit"]
            if not isinstance(v, int) or isinstance(v, bool) or not 1 <= v <= 2000:
                raise ValueError(f"{where}: mail.daily_limit must be from 1 to 2000")
            out.daily_limit = v
        for key in ("postal_address", "unsubscribe"):
            if key in data:
                v = data[key]
                if not isinstance(v, str) or not v.strip() or len(v) > 400:
                    raise ValueError(f"{where}: mail.{key} must be a string of at most 400 characters")
                setattr(out, key, " ".join(v.split()))
        return out

    def describe(self) -> str:
        where = "set" if self.postal_address else "not set, so marketing messages are refused"
        return f"mail: every send asks; at most {self.daily_limit} recipients a day per account; postal address {where}"


def parse_accounts(data: Any, where: str, base: str | None) -> dict[str, Account]:
    if not isinstance(data, dict):
        raise ValueError(f"{where}: [accounts] must hold one table per account")
    return {name: parse_account(name, value, where, base) for name, value in data.items()}


# ---------------------------------------------------------------- choosing the account of a call

SCOPES = {
    "mail.search": "mail.read", "mail.read": "mail.read", "mail.draft": "mail.draft", "mail.send": "mail.send",
    "mail.label": "mail.organize", "mail.move": "mail.organize",
    "calendar.events": "calendar.read", "calendar.create": "calendar.write", "contacts.search": "contacts.read",
    "notes.search": "notes.read", "notes.read": "notes.read", "notes.write": "notes.write",
}
PERSONAL_SCOPES = ("mail.read", "mail.draft", "mail.send", "mail.suppress", "mail.organize", "calendar.read",
                   "calendar.write",
                   "contacts.read", "notes.read", "notes.write")


def choose(ctx, service: str, scope: str, name: Any) -> Account:
    """The account a call uses: the one it names, or the only granted account that has the service."""
    policy = ctx.policy
    accounts: dict[str, Account] = getattr(policy, "accounts", None) or {}
    with_service = {n: a for n, a in accounts.items() if service in a.services}
    if name:
        account = accounts.get(str(name))
        if account is None:
            raise CapabilityError(f"no account named {name!r} in the policy's [accounts] "
                                  f"({', '.join(sorted(accounts)) or 'none'})", type="InputError", retryable=False)
        if service not in account.services:
            raise CapabilityError(f"account {name} has no {service} ({account.kind}: "
                                  f"{', '.join(account.services)})", type="InputError", retryable=False)
    else:
        granted = [a for n, a in sorted(with_service.items()) if ctx.permissions.allows(scope, n, ctx.workdir)]
        if not granted:
            raise PermissionDenied(f"{ctx.capability}: no account with {service} is granted for {scope} "
                                   f"(granted: {ctx.permissions.describe(scope)})")
        if len(granted) > 1:
            raise CapabilityError(f"{ctx.capability}: several accounts can do this ({', '.join(a.name for a in granted)}):"
                                  " name one with account:", type="InputError", retryable=False)
        account = granted[0]
    if not ctx.permissions.allows(scope, account.name, ctx.workdir):
        raise PermissionDenied(f"{ctx.capability} needs {scope} on account {account.name}, which is not granted "
                               f"(granted: {ctx.permissions.describe(scope)})")
    return account
