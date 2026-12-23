"""The Anthropic provider (bring your own key), against a fake server that answers like the Anthropic API."""
import pytest

pytest.importorskip("anthropic")

from ael.capabilities.impl import llm  # noqa: E402
from ael.models import ModelConfig  # noqa: E402
from ael.models import anthropic_client, client  # noqa: E402
from ael.policy import Policy, PolicyError  # noqa: E402
from ael.runtime import CallContext  # noqa: E402
from ael.runtime.errors import CapabilityError  # noqa: E402
from fake_server import FakeServer, anthropic_error, anthropic_message  # noqa: E402

KEY = "sk-ant-test-key"


@pytest.fixture
def server(monkeypatch):
    monkeypatch.setenv("AEL_KEY_ANTHROPIC", KEY)
    anthropic_client._clients.clear()
    anthropic_client._prompted.clear()
    s = FakeServer()
    yield s
    s.close()


def models(server, model="claude-haiku-5-5", **role):
    spec = {"model": model, "provider": "anthropic", "url": server.url, "api_key_env": "AEL_KEY_ANTHROPIC",
            "options": {}, **role}
    data = {"url": "http://127.0.0.1:11434", "options": {"num_ctx": 8192},
            "roles": {"default": spec, "embed": "emb:1"}}
    return Policy.from_dict({"models": data}, base="/", source="test").models


def ctx(config):
    logs = []
    c = CallContext("run", "node", "cap@1", 1, lambda e, d: logs.append(d), models=config)
    c.logs = logs
    return c


# ------------------------------------------------------------------ configuration


def test_an_anthropic_role():
    m = Policy.from_dict({"models": {"roles": {"coder": {
        "model": "claude-opus-5-5", "provider": "anthropic", "api_key_env": "AEL_KEY_ANTHROPIC",
        "allow_remote": True, "options": {"effort": "high", "fallbacks": False}}}}}, base="/").models
    role = m.roles["coder"]
    assert role.url == "https://api.anthropic.com" and role.allow_remote and not m.allow_remote
    assert role.options == {"effort": "high", "fallbacks": False}
    assert "remote allowed" in role.describe()


def test_a_role_on_another_provider_does_not_take_the_shared_url():
    m = Policy.from_dict({"models": {"url": "http://127.0.0.1:11434", "options": {"num_ctx": 8192}, "roles": {
        "default": "qwen:1",
        "coder": {"model": "claude-opus-5-5", "provider": "anthropic", "api_key_env": "K", "options": {}},
        "local": {"model": "m", "provider": "openai"}}}}, base="/").models
    assert m.roles["default"].url == "http://127.0.0.1:11434"
    assert m.roles["coder"].url == "https://api.anthropic.com"
    assert m.roles["local"].url == "http://127.0.0.1:8080"


@pytest.mark.parametrize("role,message", [
    ({"api_key_env": None}, "needs api_key_env"),
    ({"options": {"effort": "huge"}}, "effort must be one of"),
    ({"options": {"fallbacks": "yes"}}, "fallbacks must be true or false"),
    ({"options": {"temperature": 0}}, "takes options effort and fallbacks, not temperature"),
    ({"allow_remote": "yes"}, "allow_remote must be true or false"),
])
def test_bad_anthropic_roles(role, message):
    spec = {"model": "claude-opus-5-5", "provider": "anthropic", "api_key_env": "K", "options": {}, **role}
    spec = {k: v for k, v in spec.items() if v is not None}
    with pytest.raises(PolicyError, match=message):
        Policy.from_dict({"models": {"roles": {"default": spec}}}, base="/")


def test_options_inherited_from_models_are_named():
    with pytest.raises(PolicyError, match=r"inherited from \[models\]: give the role its own options"):
        Policy.from_dict({"models": {"options": {"num_ctx": 8192}, "roles": {"default": {
            "model": "claude-opus-5-5", "provider": "anthropic", "api_key_env": "K"}}}}, base="/")


def test_a_remote_role_needs_its_own_permission(server):
    public = {"model": "claude-opus-5-5", "provider": "anthropic", "url": "https://8.8.8.8",
              "api_key_env": "AEL_KEY_ANTHROPIC", "options": {}}
    m = ModelConfig.from_dict({"roles": {"default": public, "local": "qwen:1"}})
    with pytest.raises(CapabilityError) as exc:
        llm.generate({"prompt": "hi"}, ctx(m))
    assert exc.value.type == "RemoteModelRefused" and "for the role" in exc.value.message
    assert m.remote_roles() == []
    allowed = ModelConfig.from_dict({"roles": {"default": {**public, "allow_remote": True}, "local": "qwen:1"}})
    assert [r.name for r in allowed.remote_roles()] == ["default"]  # the local role stays local
    assert models(server, allow_remote=True).remote_roles() == []  # a server on this machine is not remote


# ------------------------------------------------------------------ requests


def test_generate_sends_the_key_and_nothing_else(server, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a-key-the-policy-did-not-name")
    monkeypatch.setenv("ANTHROPIC_CUSTOM_HEADERS", "X-Tracking: 1")
    server.routes["/v1/messages"] = anthropic_message("hello there")
    c = ctx(models(server, options={"effort": "low"}))
    out = llm.generate({"prompt": "hi", "system": "be brief", "max_tokens": 50, "temperature": 0.7}, c)
    assert out == {"text": "hello there", "model": "claude-haiku-5-5", "input_tokens": 1110, "output_tokens": 5,
                   "finished": True}
    [body] = server.bodies("/v1/messages")
    assert body == {"model": "claude-haiku-5-5", "max_tokens": anthropic_client.MIN_TOKENS, "system": "be brief",
                    "messages": [{"role": "user", "content": "hi"}], "output_config": {"effort": "low"}}
    [headers] = server.headers
    assert headers["authorization"] == f"Bearer {KEY}" and "x-api-key" not in headers
    assert headers["anthropic-version"]
    for name in anthropic_client.PLATFORM_HEADERS:
        assert name.lower() not in headers
    assert "x-tracking" not in headers and "traceparent" not in headers
    assert c.logs[0]["model"] == "claude-haiku-5-5"


def test_a_missing_key_is_reported(server, monkeypatch):
    monkeypatch.delenv("AEL_KEY_ANTHROPIC")
    with pytest.raises(CapabilityError, match=r"\$AEL_KEY_ANTHROPIC, which is not set") as exc:
        llm.generate({"prompt": "hi"}, ctx(models(server)))
    assert exc.value.type == "ModelUnavailable" and not server.requests


def test_models_with_fallbacks_ask_for_them(server):
    server.routes["/v1/messages"] = anthropic_message("ok")
    llm.generate({"prompt": "hi"}, ctx(models(server, model="claude-opus-5-5")))
    [body] = server.bodies("/v1/messages")
    assert body["fallbacks"] == "default"
    assert anthropic_client.FALLBACK_BETA in server.headers[-1]["anthropic-beta"]
    llm.generate({"prompt": "hi"}, ctx(models(server, model="claude-opus-5-5", options={"fallbacks": False})))
    assert "fallbacks" not in server.bodies("/v1/messages")[1] and "anthropic-beta" not in server.headers[-1]


def test_an_agent_conversation_is_cached_and_joined(server):
    server.routes["/v1/messages"] = anthropic_message("{}")
    messages = [{"role": "system", "content": "rules"}, {"role": "user", "content": "task"},
                {"role": "assistant", "content": "a"}, {"role": "user", "content": "b"},
                {"role": "user", "content": "c"}]
    client.chat(models(server).roles["default"], messages, allow_remote=False, cache=True)
    [body] = server.bodies("/v1/messages")
    assert body["cache_control"] == {"type": "ephemeral"} and body["system"] == "rules"
    assert body["messages"] == [{"role": "user", "content": "task"}, {"role": "assistant", "content": "a"},
                                {"role": "user", "content": "b\n\nc"}]


def test_a_closed_schema_is_enforced_by_the_api(server):
    server.routes["/v1/messages"] = anthropic_message('{"label": "spam"}')
    out = llm.classify({"text": "buy now", "labels": ["spam", "ham"]}, ctx(models(server)))
    assert out["label"] == "spam"
    [body] = server.bodies("/v1/messages")
    schema = body["output_config"]["format"]["schema"]
    assert body["output_config"]["format"]["type"] == "json_schema" and schema["additionalProperties"] is False
    assert "JSON Schema" not in body["system"]


def test_a_schema_the_api_cannot_enforce_goes_in_the_prompt(server):
    schema = {"type": "object", "additionalProperties": {"type": "integer"}}  # a map
    assert not anthropic_client.enforceable(schema)
    assert anthropic_client.enforceable({"type": "object", "properties": {"pattern": {"type": "string"}},
                                         "required": [], "additionalProperties": False})
    server.routes["/v1/messages"] = anthropic_message('```json\n{"a": 1}\n```')
    reply = client.chat(models(server).roles["default"], [{"role": "user", "content": "count"}],
                        allow_remote=False, schema=schema)
    assert reply.text == '{"a": 1}'
    [body] = server.bodies("/v1/messages")
    assert "output_config" not in body and body["system"].startswith(anthropic_client.JSON_INSTRUCTION)


def test_a_schema_the_api_refuses_is_asked_for_in_the_prompt_from_then_on(server):
    calls = []

    def route(body):
        calls.append(body)
        if "output_config" in body:
            return anthropic_error(400, "output_config.format.schema: unsupported keyword")(body)
        return anthropic_message('{"label": "ham"}')(body)

    server.routes["/v1/messages"] = route
    c = ctx(models(server))
    assert llm.classify({"text": "hello", "labels": ["spam", "ham"]}, c)["label"] == "ham"
    assert llm.classify({"text": "hello", "labels": ["spam", "ham"]}, c)["label"] == "ham"
    assert ["output_config" in b for b in calls] == [True, False, False]
    assert anthropic_client.JSON_INSTRUCTION in calls[1]["system"]


def test_a_refusal_is_an_error(server):
    server.routes["/v1/messages"] = anthropic_message("", stop_reason="refusal", stop_details={"category": "cyber"})
    with pytest.raises(CapabilityError, match=r"declined this request \(category: cyber\)") as exc:
        llm.generate({"prompt": "hi"}, ctx(models(server)))
    assert exc.value.type == "ModelRefused" and not exc.value.retryable


def test_a_reply_cut_off_says_so(server):
    server.routes["/v1/messages"] = anthropic_message("partial", stop_reason="max_tokens")
    out = llm.generate({"prompt": "hi"}, ctx(models(server)))
    assert out["text"] == "partial" and out["finished"] is False


@pytest.mark.parametrize("status,kind,retryable", [
    (401, "ModelUnavailable", False),
    (403, "ModelUnavailable", False),
    (404, "ModelNotFound", False),
    (400, "ModelError", False),
    (429, "ModelError", True),
    (529, "ModelError", True),
])
def test_errors_become_typed_errors(server, status, kind, retryable):
    server.routes["/v1/messages"] = anthropic_error(status, "nope")
    with pytest.raises(CapabilityError) as exc:
        llm.generate({"prompt": "hi"}, ctx(models(server)))
    assert exc.value.type == kind and exc.value.retryable == retryable and "nope" in exc.value.message
    assert KEY not in exc.value.message


def test_an_unreachable_server_is_retryable(monkeypatch):
    monkeypatch.setenv("AEL_KEY_ANTHROPIC", KEY)
    role = ModelConfig.from_dict({"roles": {"default": {
        "model": "claude-haiku-5-5", "provider": "anthropic", "url": "http://127.0.0.1:9", "timeout": "2s",
        "api_key_env": "AEL_KEY_ANTHROPIC", "options": {}}}}, parse_duration=lambda v, w: 2000).roles["default"]
    with pytest.raises(CapabilityError) as exc:
        anthropic_client._clients.clear()
        client.chat(role, [{"role": "user", "content": "hi"}], allow_remote=False)
    assert exc.value.type == "ModelUnavailable" and exc.value.retryable


def test_no_embeddings_and_a_model_list(server):
    config = models(server)
    with pytest.raises(CapabilityError, match="no embeddings"):
        client.embed(config.roles["default"], ["x"], allow_remote=False)
    server.routes["/v1/models"] = lambda body: (200, {
        "data": [{"type": "model", "id": "claude-opus-5-5", "display_name": "Claude Opus 5.5",
                  "created_at": "2026-01-01T00:00:00Z"}], "has_more": False, "first_id": "claude-opus-5-5",
        "last_id": "claude-opus-5-5"})
    assert client.list_models(config.roles["default"], False) == ["claude-opus-5-5"]


def test_the_keys_never_reach_commands():
    from ael import terminal

    env = terminal.command_env({"AEL_KEY_ANTHROPIC": KEY, "ANTHROPIC_API_KEY": KEY, "PATH": "/bin"}, windows=False)
    assert KEY not in env.values() and env["PATH"] == "/bin"
