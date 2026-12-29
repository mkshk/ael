"""A saved API key given to a terminal command as an environment variable (ael.keys, decision 0026 item 4): the
person lets a key reach commands by naming its variable; each such command waits for them, even under an allow
rule; the card names the key and the variable; the value goes only into the command's environment and is masked
in what it prints."""
from __future__ import annotations

import asyncio
import json
import sys

import pytest

from ael.capabilities.impl import terminal as terminal_impl
from ael.permissions import PermissionSet
from ael.policy import Policy
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError
from ael.terminal import Output

SECRET = "ghp_" + "Zx9" * 12


def policy(folder, env="GITHUB_TOKEN", allow=("python *",)):
    keys = {"github": {"urls": ["https://api.github.com"], **({"env": env} if env else {})},
            "maps": {"urls": ["https://maps.example.com"]}}
    return Policy.from_dict({"permissions": {"terminal.run": [str(folder)]}, "terminal": {"allow": list(allow)},
                             "keys": keys, "approvals": {"effects": []}}, base="/", source="t")


def ctx(folder, pol, preview=None):
    perms = PermissionSet.from_values({"terminal.run": [str(folder)]}, str(folder))
    c = CallContext("run", "node", "terminal.run", 1, permissions=perms, workdir=str(folder), policy=pol)
    c.preview = preview
    return c


def py(code: str) -> str:
    return f'"{sys.executable}" -c "{code}"'


@pytest.fixture
def key(monkeypatch):
    monkeypatch.setenv("AEL_APIKEY_GITHUB", SECRET)


def test_a_command_with_a_key_always_asks_and_its_card_names_the_key(tmp_path, key):
    pol = policy(tmp_path)
    command = "python build.py"
    assert not pol.needs_approval("terminal.run", "irreversible", {"command": command})  # the allow rule
    assert pol.needs_approval("terminal.run", "irreversible", {"command": command, "keys": ["github"]})
    assert pol.needs_approval("process.start", "irreversible", {"command": command, "keys": ["github"]})
    preview = terminal_impl.run_preview({"command": command, "keys": ["github"]}, ctx(tmp_path, pol))
    assert preview["keys"] == [{"name": "github", "env": "GITHUB_TOKEN"}] and "rule" not in preview
    assert SECRET not in json.dumps(preview)
    assert "rule" in terminal_impl.run_preview({"command": command}, ctx(tmp_path, pol))


def test_only_a_key_the_person_gives_commands_reaches_one(tmp_path, key):
    pol = policy(tmp_path)
    for names, kind in ((["maps"], "PermissionDenied"), (["nope"], "InvalidArgument"), ("github", "InvalidArgument"),
                        (["github"] * 9, "InvalidArgument")):
        with pytest.raises(CapabilityError) as info:
            terminal_impl.run_preview({"command": "python x.py", "keys": names}, ctx(tmp_path, pol))
        assert info.value.type == kind, names


def test_the_command_gets_the_key_in_its_variable_and_never_prints_it(tmp_path, key):
    pol = policy(tmp_path)
    command = py("import os; v = os.environ['GITHUB_TOKEN']; print(len(v)); print('token:', v)")
    preview = terminal_impl.run_preview({"command": command, "keys": ["github"]}, ctx(tmp_path, pol))
    logged = []
    c = ctx(tmp_path, pol, preview)
    c.log = lambda message, **data: logged.append((message, data))
    out = asyncio.run(terminal_impl.run({"command": command, "keys": ["github"]}, c))
    assert out["exit_code"] == 0 and str(len(SECRET)) in out["output"], out
    assert SECRET not in json.dumps(out) and SECRET not in json.dumps(logged, default=str)
    assert "[redacted]" in out["output"] and any("github as GITHUB_TOKEN" in m for m, _ in logged)


def test_the_keys_approved_are_the_keys_given(tmp_path, key, monkeypatch):
    pol = Policy.from_dict({"permissions": {"terminal.run": [str(tmp_path)]},
                            "keys": {"github": {"urls": ["https://api.github.com"], "env": "GITHUB_TOKEN"},
                                     "npm": {"urls": ["https://registry.npmjs.org"], "env": "NPM_TOKEN"}}},
                           base="/", source="t")
    monkeypatch.setenv("AEL_APIKEY_NPM", "npm_" + "q" * 30)
    preview = terminal_impl.run_preview({"command": "python x.py", "keys": ["github"]}, ctx(tmp_path, pol))
    with pytest.raises(CapabilityError) as info:
        asyncio.run(terminal_impl.run({"command": "python x.py", "keys": ["github", "npm"]},
                                      ctx(tmp_path, pol, preview)))
    assert info.value.type == "ApprovalStale"


def test_a_key_with_no_value_yet_says_where_to_save_it(tmp_path, monkeypatch):
    monkeypatch.delenv("AEL_APIKEY_GITHUB", raising=False)
    pol = policy(tmp_path)
    preview = terminal_impl.run_preview({"command": "python x.py", "keys": ["github"]}, ctx(tmp_path, pol))
    with pytest.raises(CapabilityError) as info:
        asyncio.run(terminal_impl.run({"command": "python x.py", "keys": ["github"]}, ctx(tmp_path, pol, preview)))
    assert info.value.type == "KeyNotSet" and "Settings → API keys" in str(info.value)


def test_a_container_gets_the_variables_name_only(tmp_path, key):
    from ael import terminal

    prepared = terminal.prepare("echo hi", str(tmp_path), {}, [],
                                terminal.Container(str(tmp_path), "node:22", "docker", "none"))
    terminal_impl.with_keys(prepared, [policy(tmp_path).keys["github"]])
    assert prepared.argv[-6:-4] == ["--env", "GITHUB_TOKEN"] and SECRET not in " ".join(prepared.argv)
    assert prepared.env["GITHUB_TOKEN"] == SECRET


def test_output_split_across_chunks_is_masked():
    got: list[str] = []
    out = Output(got.append, (SECRET,))
    half = len(SECRET) // 2
    for chunk in ("start ", SECRET[:half], SECRET[half:], " middle ", SECRET, " end"):
        out.add(chunk)
    out.flush()
    assert SECRET not in "".join(got) and SECRET[:half] not in "".join(got)
    assert out.text()[0] == "start [redacted] middle [redacted] end"
