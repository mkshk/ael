"""The roster's status: ready, needs setup or unsupported, from a capability's requirements (ael.readiness)."""
from ael import readiness
from ael.capabilities import Registry
from ael.policy import Policy

from test_serve import serve  # noqa: F401  (the fixture)


def machine(paths=(), modules=(), app=False, platform="linux"):
    return readiness.Machine(platform=platform, which=lambda name: f"/usr/bin/{name}" if name in paths else None,
                             has_module=lambda name: name in modules, app_renders=lambda: app)


EMPTY = Policy.from_dict({}, base="/")
FULL = Policy.from_dict({"models": {"roles": {"chat": {"provider": "ollama", "model": "qwen3:4b"}}},
                         "web": {"search": {"provider": "brave"}}, "sandbox": {"docker": "podman"}}, base="/")


def test_each_module_is_checked_against_the_policy_and_the_machine():
    every = {"modules": ["models", "browser", "docker", "git", "search"]}
    out = readiness.status(every, EMPTY, machine())
    assert out["state"] == "needs_setup" and len(out["reasons"]) == 5
    text = "\n".join(out["reasons"])
    assert "Setup installs them" in text and "playwright install chromium" in text and "'docker' is not on PATH" in text
    assert "git is not installed" in text and "Settings → Web search" in text
    ready = readiness.status(every, FULL, machine(paths=("podman", "git"), app=True))
    assert ready == {"state": "ready", "reasons": []}
    # Playwright instead of the app; the sandbox's own command is the one looked for
    assert readiness.status({"modules": ["browser"]}, EMPTY, machine(modules=("playwright",)))["state"] == "ready"
    assert "'podman' is not on PATH" in readiness.status({"modules": ["docker"]}, FULL, machine(paths=("docker",)))["reasons"][0]
    assert readiness.status({"modules": ["models"]}, None, machine())["state"] == "needs_setup"  # a broken policy
    assert "does not know" in readiness.status({"modules": ["teleporter"]}, FULL, machine())["reasons"][0]
    assert readiness.status(None, EMPTY, machine()) == {"state": "ready", "reasons": []}


def test_a_capability_for_other_systems_is_unsupported_here():
    req = {"modules": ["git"], "hardware": {"os": ["macos", "windows"]}}
    assert readiness.status(req, FULL, machine(platform="linux")) == {
        "state": "unsupported", "reasons": ["runs on macos, windows, not on linux"]}
    assert readiness.status(req, FULL, machine(paths=("git",), platform="darwin"))["state"] == "ready"
    assert readiness.status(req, FULL, machine(platform="win32"))["state"] == "needs_setup"
    assert readiness.this_system("linux2") == "linux"


def test_every_builtin_requirement_is_known():
    from ael import modules

    manifests, errors = modules.catalog()
    offered = {cap for m in manifests.values() for cap in m.capabilities}
    for spec in Registry.default().all():
        for module in (spec.requirements or {}).get("modules", []):
            if "." in module:  # a capability that an installable module in the catalogue provides
                assert module in offered, (spec.name, module, errors)
            else:
                assert module in readiness.MODULES, (spec.name, module)


def test_the_roster_says_what_is_ready(serve):
    client = serve('[web.search]\nprovider = "mojeek"\n')
    status, _, data = client.get("/v1/capabilities")
    assert status == 200
    by_name = {c["name"]: c["status"] for c in data["capabilities"]}
    assert all(s["state"] in readiness.STATES for s in by_name.values())
    assert by_name["filesystem.read"] == {"state": "ready", "reasons": []}
    assert by_name["web.search"] == {"state": "ready", "reasons": []}
    assert by_name["llm.generate"]["state"] == "needs_setup" and "Setup installs them" in by_name["llm.generate"]["reasons"][0]
    status, _, one = client.get("/v1/capabilities/web.search")
    assert status == 200 and one["status"]["state"] == "ready"
