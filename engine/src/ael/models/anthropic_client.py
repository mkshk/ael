"""The Anthropic provider (bring your own key, plan D8), through the official `anthropic` SDK.

An optional extra (`pip install 'ael[anthropic]'`), imported only when a role uses it.

A call sends the role's model, the request, and the key from the role's
`api_key_env`. Nothing else is sent:

- The SDK's own credential search is never used: not `ANTHROPIC_API_KEY`, not an
  `ant auth login` profile, nothing the machine happens to hold.
- The SDK's platform headers are removed: operating system, architecture,
  Python version, package version.
- Headers from `ANTHROPIC_CUSTOM_HEADERS` are removed too.
- The SDK's OpenTelemetry spans and trace-context propagation are off.

What stays is the SDK's `User-Agent` (its name and version), the API version,
and its retry and timeout headers.
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
from typing import Any

from .. import redact
from ..runtime.errors import CapabilityError
from .config import Role, check_local

EFFORTS = ("low", "medium", "high", "xhigh", "max")
OPTION_KEYS = frozenset({"effort", "fallbacks"})
# Reasoning is always on for current models and counts toward max_tokens: a small limit would end the reply in
# the middle of the model's thinking, so a request never asks for less than this.
MIN_TOKENS = 16000
# On a refusal, the API answers with a model the request names or picks: see docs/MODELS.md.
FALLBACK_BETA = "server-side-fallback-2026-07-01"
FALLBACK_MODELS = frozenset({"claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5",
                             "claude-sonnet-5-5"})
PLATFORM_HEADERS = ("X-Stainless-OS", "X-Stainless-Arch", "X-Stainless-Runtime", "X-Stainless-Runtime-Version",
                    "X-Stainless-Lang", "X-Stainless-Package-Version", "X-Stainless-Async")
JSON_INSTRUCTION = ("Reply with one JSON value and nothing else: no prose, no code fence. It must match this "
                    "JSON Schema:\n")

_clients: dict[tuple, Any] = {}
_lock = threading.Lock()
# Schemas the API refused to enforce: from then on they are asked for in the prompt instead.
_prompted: set[str] = set()


def sdk():
    try:
        import anthropic
    except ImportError:
        raise CapabilityError("a model role uses provider anthropic, and the anthropic package is not installed: "
                              "pip install 'ael[anthropic]'", type="ModelUnavailable", retryable=False) from None
    return anthropic


def _client(role: Role, allow_remote: bool):
    check_local(role.url, allow_remote or role.allow_remote)
    anthropic = sdk()
    key = os.environ.get(role.api_key_env or "")
    redact.register(key)  # masked in the log and the run store
    if not key:
        raise CapabilityError(f"role {role.name} wants an API key in ${role.api_key_env}, which is not set",
                              type="ModelUnavailable", retryable=False)
    fingerprint = hashlib.sha256(key.encode()).hexdigest()
    cache_key = (role.url, role.timeout_s, fingerprint)
    with _lock:
        client = _clients.get(cache_key)
        if client is None:
            headers = {name: anthropic.Omit() for name in PLATFORM_HEADERS}
            for line in os.environ.get("ANTHROPIC_CUSTOM_HEADERS", "").split("\n"):
                name = line.partition(":")[0].strip()
                if ":" in line and name:
                    headers[name] = anthropic.Omit()
            client = anthropic.Anthropic(api_key=key, base_url=role.url, timeout=role.timeout_s, max_retries=2,
                                         default_headers=headers,
                                         open_telemetry={"traces": False, "propagation": False})
            _clients[cache_key] = client
    return client


def _conversation(messages: list[dict]) -> tuple[str, list[dict]]:
    """The leading system messages become the system prompt. A later one (not used by AEL today) is passed on as
    a user message, so nothing is dropped. Consecutive messages of one role are joined."""
    system: list[str] = []
    turns: list[dict] = []
    for message in messages:
        role, content = message["role"], message["content"]
        if role == "system" and not turns:
            system.append(content)
            continue
        role = "assistant" if role == "assistant" else "user"
        if turns and turns[-1]["role"] == role:
            turns[-1]["content"] += "\n\n" + content
        else:
            turns.append({"role": role, "content": content})
    if not turns:
        turns.append({"role": "user", "content": ""})
    return "\n\n".join(system), turns


BOUNDS = frozenset({"minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength",
                    "maxLength", "minItems", "maxItems", "uniqueItems", "pattern"})


def enforceable(schema: Any) -> bool:
    """Whether the API can enforce the schema while decoding: every object closed (`additionalProperties: false`,
    so no maps and no open objects) and no numeric or length bounds."""
    if not isinstance(schema, dict):
        return True
    if BOUNDS & schema.keys():
        return False
    if ("additionalProperties" in schema or schema.get("type") == "object") \
            and schema.get("additionalProperties") is not False:
        return False
    children = [*(schema.get("properties") or {}).values(), *(schema.get("$defs") or {}).values(),
                *schema.get("anyOf", []), *schema.get("allOf", [])]
    if "items" in schema:
        children.append(schema["items"])
    return all(enforceable(child) for child in children)


def _schema_problem(exc) -> bool:
    text = str(getattr(exc, "message", "") or exc).lower()
    return any(word in text for word in ("schema", "output_config", "format"))


def _unfence(text: str) -> str:
    stripped = text.strip()
    if stripped.startswith("```"):
        stripped = stripped.split("\n", 1)[1] if "\n" in stripped else ""
        if stripped.rstrip().endswith("```"):
            stripped = stripped.rstrip()[:-3]
    return stripped.strip()


def chat(role: Role, messages: list[dict], *, allow_remote: bool, schema: dict | None, max_tokens: int | None,
         cache: bool = False):
    from .client import Reply

    anthropic = sdk()
    client = _client(role, allow_remote)
    system, turns = _conversation(messages)
    params: dict[str, Any] = {"model": role.model, "max_tokens": max(max_tokens or 0, MIN_TOKENS), "messages": turns}
    if cache:  # a conversation sent again with more on the end: its start is read from the cache
        params["cache_control"] = {"type": "ephemeral"}
    output_config: dict[str, Any] = {}
    if role.options.get("effort"):
        output_config["effort"] = role.options["effort"]
    fingerprint = hashlib.sha256(json.dumps(schema, sort_keys=True).encode()).hexdigest() if schema else ""
    enforced = schema is not None and fingerprint not in _prompted and enforceable(schema)
    if enforced:
        output_config["format"] = {"type": "json_schema", "schema": schema}
    elif schema is not None:
        system = (system + "\n\n" if system else "") + JSON_INSTRUCTION + json.dumps(schema)
    if system:
        params["system"] = system
    if output_config:
        params["output_config"] = output_config
    try:
        try:
            message = _create(client, role, params)
        except anthropic.BadRequestError as exc:
            if not (enforced and _schema_problem(exc)):
                raise
            _prompted.add(fingerprint)  # this schema cannot be enforced: ask for it in the prompt instead
            output_config.pop("format")
            if not output_config:
                params.pop("output_config")
            params["system"] = (system + "\n\n" if system else "") + JSON_INSTRUCTION + json.dumps(schema)
            enforced = False
            message = _create(client, role, params)
    except anthropic.APIError as exc:
        raise _error(role, exc, anthropic) from None
    if message.stop_reason == "refusal":
        details = getattr(message, "stop_details", None)
        category = getattr(details, "category", None) or (details.get("category") if isinstance(details, dict)
                                                          else None)
        raise CapabilityError(f"the model ({role.model}) declined this request"
                              + (f" (category: {category})" if category else ""), type="ModelRefused",
                              retryable=False)
    text = "".join(block.text for block in message.content if getattr(block, "type", "") == "text")
    thinking = "".join(getattr(block, "thinking", "") or "" for block in message.content
                       if getattr(block, "type", "") == "thinking")
    if schema is not None and not enforced:
        text = _unfence(text)
    usage = message.usage
    used = sum(int(getattr(usage, name, 0) or 0)
               for name in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
    return Reply(text=text, model=message.model or role.model, input_tokens=used,
                 output_tokens=int(usage.output_tokens or 0),
                 finished=message.stop_reason not in ("max_tokens", "model_context_window_exceeded"),
                 thinking=thinking)


def _create(client, role: Role, params: dict):
    if role.options.get("fallbacks", True) and role.model in FALLBACK_MODELS:
        return client.beta.messages.create(**params, betas=[FALLBACK_BETA], fallbacks="default")
    return client.messages.create(**params)


def _error(role: Role, exc, anthropic) -> CapabilityError:
    detail = getattr(exc, "message", "") or str(exc)
    if isinstance(exc, anthropic.APIConnectionError):  # also a timeout
        return CapabilityError(f"cannot reach {role.url}: {detail}", type="ModelUnavailable", retryable=True)
    status = getattr(exc, "status_code", 0) or 0
    if status in (401, 403):
        return CapabilityError(f"{role.url} refused the key in ${role.api_key_env} ({status}): {detail}",
                               type="ModelUnavailable", retryable=False)
    if status == 404:
        return CapabilityError(f"model {role.model} (role {role.name}) is not available at {role.url}: {detail}",
                               type="ModelNotFound", retryable=False)
    return CapabilityError(f"{role.url} rejected the request ({status}): {detail}", type="ModelError",
                           retryable=status >= 500 or status == 429)


def list_models(role: Role, allow_remote: bool) -> list[str]:
    anthropic = sdk()
    client = _client(role, allow_remote)
    try:
        return [model.id for model in client.models.list()]
    except anthropic.APIError as exc:
        raise _error(role, exc, anthropic) from None
