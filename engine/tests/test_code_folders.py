"""Folders given for code (decision 0023, item 2): the person attaches a folder to a request, or picks one on a
folder card, marked for code. The grant is the coding agent's scopes in that folder for that run, and no
filesystem.write, so every change goes through the D9 tools."""
import os
from pathlib import Path

import pytest

from ael import person
from ael.policy import WORKSPACE_SCOPES


@pytest.fixture
def project(tmp_path):
    p = tmp_path / "proj"
    p.mkdir()
    return p


def test_a_folder_picked_for_code_grants_the_coding_scopes_and_no_file_writes(project):
    value, grants = person.check_answer("human.request_folder", {"purpose": "the project", "code": True},
                                        {"path": str(project), "write": True}, base="/")
    assert value == {"path": str(project), "write": False, "code": True}
    got = grants.to_dict()
    assert got["filesystem.read"] == [str(project)] and "filesystem.write" not in got
    assert {s: got[s] for s in WORKSPACE_SCOPES} == {s: [str(project)] for s in WORKSPACE_SCOPES}


def test_a_folder_card_that_did_not_ask_for_code_grants_none(project):
    value, grants = person.check_answer("human.request_folder", {"purpose": "x"},
                                        {"path": str(project), "code": True}, base="/")
    assert "code" not in value and set(grants.to_dict()) == {"filesystem.read"}


def test_the_person_may_decline_code_on_a_card_that_asked_for_it(project):
    value, grants = person.check_answer("human.request_folder", {"purpose": "x", "code": True},
                                        {"path": str(project), "code": False}, base="/")
    assert value == {"path": str(project), "write": False} and set(grants.to_dict()) == {"filesystem.read"}


def test_the_home_folder_is_not_given_for_code(monkeypatch, tmp_path):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    with pytest.raises(person.AnswerError, match="home folder"):
        person.check_answer("human.request_folder", {"purpose": "x", "code": True}, str(tmp_path), base="/")


def test_a_folder_attached_for_code_to_a_request(project):
    normalised, grants = person.start_grants({"folders": [{"path": str(project), "code": True, "write": True}]}, "/")
    assert normalised["folders"] == [{"path": str(project), "write": False, "code": True}]
    got = grants.to_dict()
    assert "filesystem.write" not in got and got["terminal.run"] == [str(project)]
    # stored with the run, the same grants come back on resume
    assert person.start_grant_set(normalised).to_dict() == got


def test_the_folder_card_may_ask_for_code():
    from ael.capabilities import Registry

    spec = Registry.default().resolve("human.request_folder")
    assert "code" in spec.inputs and set(person.ASK_GRANTS["human.request_folder"]) >= set(WORKSPACE_SCOPES)
