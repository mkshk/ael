"""Connectors: tools for online services, generated from the services' own API descriptions (docs/CONNECTORS.md,
decision 0026).

- `spec`: a connector's manifest (its account fields, auth and operations) and the capability contracts it gives;
- `accounts`: the person's connected accounts, `[connectors.<account>]` in the policy, and their secrets;
- `call`: one call, sent with the account's credentials to the hosts the manifest names.

The manifests ship in `ael/connectors/manifests/`; the generator that writes them, from each service's OpenAPI
description, Google discovery document or a curated list, is development tooling (engine/connectors/).
"""
from __future__ import annotations

from functools import lru_cache

from .spec import ConnectorError, Service, manifest, service, services


@lru_cache(maxsize=1)
def outbound_mail() -> frozenset[str]:
    """Capability names of the operations that send email: every call waits for approval, as mail.send does."""
    return frozenset(f"{s.name}.{op.name}" for s in services().values() for op in s.operations if op.outbound_mail)


def add_to(registry) -> None:
    """Every shipped connector's operations, as capabilities, into a registry."""
    for svc in services().values():
        registry.add_manifest(manifest(svc), f"builtin:connectors/{svc.name}.json")


__all__ = ["ConnectorError", "Service", "add_to", "outbound_mail", "service", "services"]
