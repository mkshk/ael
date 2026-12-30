"""Model roles, from the trusted policy file.

    [models]
    provider = "ollama"                 # or "openai": an OpenAI-compatible server (llama-server, vLLM, ...)
                                        # or "anthropic": the Anthropic API, with your own key (docs/MODELS.md)
    url = "http://127.0.0.1:11434"
    options = { num_ctx = 8192 }        # sent with every request, verbatim
    seed = 0
    timeout = "300s"
    max_input_chars = 24000

    [models.roles]
    default = "qwen3.5:9b-q4_K_M"
    embed = { model = "qwen3-embedding:0.6b", options = {} }   # own options replace the shared ones
    coder = { model = "claude-opus-5-5", provider = "anthropic", api_key_env = "AEL_KEY_ANTHROPIC",
              allow_remote = true, options = { effort = "medium" } }

Workflows name roles (`role: "embed"`), never models or servers: which model
runs, and where, is the operator's decision. Only local and private-network
servers are used unless `allow_remote = true`, for one role or for all of them.
"""
from __future__ import annotations

import ipaddress
import socket
from dataclasses import dataclass, field
from urllib.parse import urlparse

PROVIDERS = ("ollama", "openai", "anthropic")
DEFAULT_URLS = {"ollama": "http://127.0.0.1:11434", "openai": "http://127.0.0.1:8080",
                "anthropic": "https://api.anthropic.com"}
ROLE_KEYS = {"model", "provider", "url", "options", "think", "max_input_chars", "timeout", "api_key_env",
             "allow_remote", "coords"}
# How a vision model gives points on an image (computer use, ael.computer): 0 to 1000 of its width and height
# (Qwen3-VL, Qwen3.5), or pixels of the image it was given (Qwen2.5-VL). Unset: from the model's family.
COORDS = ("norm1000", "pixels")
MODEL_KEYS = {"provider", "url", "options", "think", "max_input_chars", "timeout", "api_key_env", "allow_remote",
              "seed", "roles"}


class ModelConfigError(ValueError):
    pass


# Roles of the agent platform (docs/plan/AGENT_PLAN.md, 4.8) that use the default model until the policy names
# their own: the orchestrator plans and replans tasks, agent runs their blocks, fast serves LLM tools.
# the agent platform's roles, until the policy names them: each falls back along this chain (a review uses the
# agents' model, decision 0028)
FALLBACK_ROLES = {"orchestrator": "default", "agent": "default", "fast": "default", "review": "agent"}


@dataclass(frozen=True)
class Role:
    name: str
    model: str
    provider: str = "ollama"
    url: str = DEFAULT_URLS["ollama"]
    options: dict = field(default_factory=dict)  # provider options sent verbatim (e.g. num_ctx)
    think: bool | None = None  # None: leave the model's default
    max_input_chars: int = 24000
    timeout_s: float = 300.0
    api_key_env: str | None = None  # an environment variable holding a key, for servers that want one
    allow_remote: bool = False  # this role may use a server outside this machine and private networks
    coords: str | None = None  # a vision model's point convention (COORDS); None: from the model's family

    def describe(self) -> str:
        extra = f", options {self.options}" if self.options else ""
        remote = ", remote allowed" if self.allow_remote else ""
        return f"{self.name} = {self.model}  ({self.provider} at {self.url}{extra}{remote})"


@dataclass(frozen=True)
class ModelConfig:
    roles: dict[str, Role] = field(default_factory=dict)
    allow_remote: bool = False
    seed: int = 0

    @classmethod
    def from_dict(cls, data: dict, where: str = "policy", parse_duration=None) -> "ModelConfig":
        if not isinstance(data, dict):
            raise ModelConfigError(f"{where}: [models] must be a table")
        unknown = set(data) - MODEL_KEYS
        if unknown:
            raise ModelConfigError(f"{where}: unknown keys in [models]: {', '.join(sorted(unknown))}")
        base = _role_fields(data, f"{where} [models]", parse_duration)
        roles_raw = data.get("roles", {})
        if not isinstance(roles_raw, dict) or not roles_raw:
            raise ModelConfigError(f"{where}: [models.roles] must name at least one role, e.g. default = \"model\"")
        roles: dict[str, Role] = {}
        for name, raw in roles_raw.items():
            if not name.replace("_", "").isalnum():
                raise ModelConfigError(f"{where}: role names are words, got {name!r}")
            spec = {"model": raw} if isinstance(raw, str) else raw
            if not isinstance(spec, dict):
                raise ModelConfigError(f"{where}: role {name} must be a model name or a table")
            unknown = set(spec) - ROLE_KEYS
            if unknown:
                raise ModelConfigError(f"{where}: unknown keys in role {name}: {', '.join(sorted(unknown))}")
            model = spec.get("model")
            if not isinstance(model, str) or not model:
                raise ModelConfigError(f"{where}: role {name} needs a model")
            own = _role_fields(spec, f"{where} role {name}", parse_duration)
            merged = {**base, **own}  # a role's own options replace the shared ones (they do not merge)
            merged.setdefault("options", {})
            provider = merged.get("provider", "ollama")
            if provider == "anthropic":
                _check_anthropic(merged, "options" in own, f"{where} role {name}")
            role_remote = spec.get("allow_remote", False)
            if not isinstance(role_remote, bool):
                raise ModelConfigError(f"{where}: role {name}: allow_remote must be true or false")
            coords = spec.get("coords")
            if coords is not None and coords not in COORDS:
                raise ModelConfigError(f"{where}: role {name}: coords must be one of {', '.join(COORDS)}")
            # The shared url is for the shared provider: a role on another provider gets that provider's
            # own default unless it names a url itself.
            same = provider == base.get("provider", "ollama")
            url = own.get("url") or (base.get("url") if same else None) or DEFAULT_URLS[provider]
            roles[name] = Role(name=name, model=model, provider=provider, url=url.rstrip("/"),
                               options=merged["options"], think=merged.get("think"),
                               max_input_chars=merged.get("max_input_chars", 24000),
                               timeout_s=merged.get("timeout_s", 300.0), api_key_env=merged.get("api_key_env"),
                               allow_remote=role_remote, coords=coords)
        allow_remote = data.get("allow_remote", False)
        seed = data.get("seed", 0)
        if not isinstance(allow_remote, bool):
            raise ModelConfigError(f"{where}: models.allow_remote must be true or false")
        if not isinstance(seed, int) or isinstance(seed, bool):
            raise ModelConfigError(f"{where}: models.seed must be a whole number")
        return cls(roles, allow_remote, seed)

    def role(self, name: str) -> Role:
        from ..runtime.errors import CapabilityError

        found = name
        while found not in self.roles and found in FALLBACK_ROLES:
            found = FALLBACK_ROLES[found]
        if found in self.roles:
            return self.roles[found]
        if name not in self.roles:
            raise CapabilityError(f"no model role {name!r} in the policy; configured: {', '.join(self.roles)}",
                                  type="ModelUnavailable", retryable=False)
        return self.roles[name]

    def remote_roles(self) -> list[Role]:
        """The roles that may send data off this machine: a server outside it and private networks, and
        permission to use it."""
        return [r for r in self.roles.values() if (self.allow_remote or r.allow_remote) and not is_local(r.url)]

    def describe(self) -> list[str]:
        lines = [r.describe() for r in self.roles.values()]
        if self.allow_remote:
            lines.append("remote model servers allowed")
        return lines


def _role_fields(data: dict, where: str, parse_duration) -> dict:
    out: dict = {}
    if "provider" in data:
        if data["provider"] not in PROVIDERS:
            raise ModelConfigError(f"{where}: provider must be one of {', '.join(PROVIDERS)}")
        out["provider"] = data["provider"]
    if "url" in data:
        url = data["url"]
        parsed = urlparse(url) if isinstance(url, str) else None
        if parsed is None or parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ModelConfigError(f"{where}: url must be an http(s) URL, got {url!r}")
        out["url"] = url
    if "options" in data:
        if not isinstance(data["options"], dict):
            raise ModelConfigError(f"{where}: options must be a table")
        out["options"] = dict(data["options"])
    if "think" in data:
        if not isinstance(data["think"], bool):
            raise ModelConfigError(f"{where}: think must be true or false")
        out["think"] = data["think"]
    if "max_input_chars" in data:
        n = data["max_input_chars"]
        if not isinstance(n, int) or isinstance(n, bool) or n <= 0:
            raise ModelConfigError(f"{where}: max_input_chars must be a positive whole number")
        out["max_input_chars"] = n
    if "timeout" in data:
        ms = parse_duration(data["timeout"], where) if parse_duration else None
        if not ms:
            raise ModelConfigError(f"{where}: timeout must be a duration such as \"300s\"")
        out["timeout_s"] = ms / 1000
    if "api_key_env" in data:
        if not isinstance(data["api_key_env"], str):
            raise ModelConfigError(f"{where}: api_key_env must name an environment variable")
        out["api_key_env"] = data["api_key_env"]
    return out


def _check_anthropic(merged: dict, own_options: bool, where: str) -> None:
    from .anthropic_client import EFFORTS, OPTION_KEYS

    if not merged.get("api_key_env"):
        raise ModelConfigError(f"{where}: provider anthropic needs api_key_env, the environment variable that holds "
                               "the key")
    options = merged["options"]
    unknown = set(options) - OPTION_KEYS
    if unknown:
        hint = "" if own_options else " (inherited from [models]: give the role its own options = {})"
        raise ModelConfigError(f"{where}: provider anthropic takes options effort and fallbacks, not "
                               f"{', '.join(sorted(unknown))}{hint}")
    if "effort" in options and options["effort"] not in EFFORTS:
        raise ModelConfigError(f"{where}: effort must be one of {', '.join(EFFORTS)}")
    if "fallbacks" in options and not isinstance(options["fallbacks"], bool):
        raise ModelConfigError(f"{where}: fallbacks must be true or false")


def is_local(url: str) -> bool:
    """Whether every address the server's name resolves to is on this machine or a private network. A name that
    does not resolve counts as remote."""
    host = urlparse(url).hostname or ""
    try:
        addresses = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except (socket.gaierror, UnicodeError):
        return False
    return all(_private(address) for address in addresses)


def _private(address: str) -> bool:
    ip = ipaddress.ip_address(address.split("%")[0])
    return ip.is_loopback or ip.is_private or ip.is_link_local


def check_local(url: str, allow_remote: bool) -> None:
    """Refuse a model server outside this machine and private networks, unless the policy allows it.

    Resolved at call time, so a name that points somewhere public is caught too."""
    from ..runtime.errors import CapabilityError

    if allow_remote:
        return
    host = urlparse(url).hostname or ""
    try:
        addresses = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except socket.gaierror as exc:
        raise CapabilityError(f"cannot resolve the model server {host!r}: {exc}", type="ModelUnavailable") from None
    for address in addresses:
        if not _private(address):
            raise CapabilityError(f"the model server {url} resolves to {address}, which is not local or private; "
                                  "AEL uses local models only unless the policy sets allow_remote = true, for the "
                                  "role or in [models]", type="RemoteModelRefused", retryable=False)
