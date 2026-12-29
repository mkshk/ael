"""Connected accounts: `[connectors.<account>]` in the policy, and their secrets outside it.

    [connectors.store]
    service = "shopify"
    shop = "my-store.myshopify.com"        # a field the connector asks for that is not secret

    [permissions]
    "connector.shopify" = ["store"]          # the app writes the grant with the account

The desktop app writes both when the person connects an account (Settings → Connectors). A secret field (a token,
a client secret) is never in the policy: the app keeps it encrypted with the OS key store and gives it to the
engine as AEL_CONNECTOR_<ACCOUNT>__<FIELD> (at start, or through PUT /v1/connectors/<account>/secrets/<field>).
An OAuth account has no secret here at all: the app holds the person's sign-in and hands the engine short-lived
access tokens when it asks (ael.connectors.auth).
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass

from .. import redact
from .spec import Field, Service, services

ACCOUNT = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
ENV_PREFIX = "AEL_CONNECTOR_"
MAX_VALUE = 8192


def env_name(account: str, field_name: str) -> str:
    """AEL_CONNECTOR_<ACCOUNT>__<FIELD>: an account name has no `_`, so `__` cannot be part of it."""
    return f"{ENV_PREFIX}{account.upper().replace('-', '_')}__{field_name.upper()}"


@dataclass(frozen=True)
class Account:
    name: str
    service: str
    settings: tuple[tuple[str, str], ...] = ()  # the non-secret fields, as written in the policy
    label: str = ""  # what the person called it, shown in the app

    @property
    def spec(self) -> Service:
        svc = services().get(self.service)
        if svc is None:  # parse_accounts refuses unknown services; a manifest removed since is caught here
            raise LookupError(f"there is no connector {self.service!r}")
        return svc

    def secret(self, name: str) -> str | None:
        value = os.environ.get(env_name(self.name, name), "")
        if value:
            redact.register(value)  # masked in the log and the run store
        return value or None

    def value(self, name: str) -> str | None:
        """A field's value: a setting from the policy, a secret from the environment, or one derived from another."""
        f = self.spec.field(name)
        if f is None:
            return None
        if f.derive is not None:
            source = self.value(f.derive[0])
            match = re.search(f.derive[1], source or "")
            return match.group(1) if match else None
        if f.secret:
            return self.secret(name)
        given = dict(self.settings).get(name)
        return given if given is not None else f.default

    def missing(self) -> list[str]:
        """The fields a call needs that have no value yet (an OAuth sign-in is the app's to check)."""
        out = []
        for f in self.spec.fields:
            if not f.optional and self.value(f.name) is None:
                out.append(f.derive[0] if f.derive else f.name)
        return list(dict.fromkeys(out))

    def to_dict(self) -> dict:
        svc = self.spec
        return {"name": self.name, "service": self.service, "label": self.label or self.name,
                "settings": dict(self.settings),
                "secrets": {f.name: self.secret(f.name) is not None for f in svc.fields if f.secret},
                "missing": self.missing(), "oauth": svc.auth.get("kind") == "oauth"}


def check_value(f: Field, value: str, where: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > MAX_VALUE or any(c in value for c in "\r\n\0"):
        raise ValueError(f"{where}: {f.name} must be one line of text")
    value = value.strip()
    if f.choices and value not in {c[0] for c in f.choices}:
        raise ValueError(f"{where}: {f.name} must be one of {', '.join(c[0] for c in f.choices)}")
    if f.pattern and not re.fullmatch(f.pattern, value):
        raise ValueError(f"{where}: {f.name} {value if not f.secret else '(hidden)'!s} is not in the form "
                         f"{f.example or f.pattern}")
    return value


def by_service(accounts: dict[str, "Account"] | None) -> dict[str, list[str]]:
    """The policy's account names for each service, sorted: what a planner may name in a `connector.*` grant."""
    out: dict[str, list[str]] = {}
    for account in (accounts or {}).values():
        out.setdefault(account.service, []).append(account.name)
    return {svc: sorted(names) for svc, names in sorted(out.items())}


def parse_accounts(data: object, where: str, known: dict[str, Service] | None = None) -> dict[str, Account]:
    known = services() if known is None else known
    if not isinstance(data, dict):
        raise ValueError(f"{where}: [connectors] must be a table of accounts")
    out: dict[str, Account] = {}
    for name, table in data.items():
        at = f"{where}: connectors.{name}"
        if not ACCOUNT.fullmatch(str(name)):
            raise ValueError(f"{at}: an account's name is lower-case letters, digits and -, at most 32")
        if not isinstance(table, dict):
            raise ValueError(f"{at} must be a table")
        service = table.get("service")
        svc = known.get(service) if isinstance(service, str) else None
        if svc is None:
            raise ValueError(f"{at}: service must name a connector ({', '.join(sorted(known)) or 'none shipped'})")
        label = table.get("label", "")
        if not isinstance(label, str) or len(label) > 60 or any(c in label for c in "\r\n\0"):
            raise ValueError(f"{at}: label must be one short line")
        settings = {}
        for key, value in table.items():
            if key in ("service", "label"):
                continue
            f = svc.field(key)
            if f is None or f.derive is not None:
                raise ValueError(f"{at}: {svc.title} has no field {key!r}")
            if f.secret:
                raise ValueError(f"{at}: {key} is a secret: AEL keeps it in the OS key store, never in the policy")
            settings[key] = check_value(f, value, at)
        out[str(name)] = Account(str(name), svc.name, tuple(sorted(settings.items())), label)
    return out


def of_service(accounts: dict[str, Account], service: str) -> list[Account]:
    return [a for a in accounts.values() if a.service == service]


__all__ = ["ACCOUNT", "Account", "ENV_PREFIX", "check_value", "env_name", "of_service", "parse_accounts"]
