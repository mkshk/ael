"""ael.followup: a question about a finished task, answered from its run record (docs/decisions/0022)."""
from __future__ import annotations

import json

import pytest

from ael import followup
from ael.models.client import Reply
from ael.models.config import ModelConfig, Role

RUN = {"workflow": "w", "status": "failed", "inputs": {"month": "March"}, "outputs": None,
       "error": {"type": "CapabilityError", "message": "the site answered 503"}}
NODES = [{"path": "fetch", "kind": "step", "call": "web.fetch", "state": "failed",
          "error": {"message": "the site answered 503"}, "result": None},
         {"path": "q", "kind": "step", "call": "human.ask", "state": "succeeded", "error": None, "result": "March"}]
QUESTIONS = [{"path": "q", "capability": "human.ask", "request": {"question": "Which month?"}, "status": "answered",
              "answer": "March"}]


def models() -> ModelConfig:
    return ModelConfig(roles={"default": Role(name="default", model="m", provider="ollama",
                                              url="http://127.0.0.1:9")})


def scripted(text: str, seen: list):
    def chat(role, messages, **kw):
        seen.append((role, messages, kw))
        return Reply(text=text, model=role.model, input_tokens=1, output_tokens=1, finished=True)
    return chat


def test_the_record_lists_what_happened_in_order():
    text = followup.record_text(RUN, NODES, QUESTIONS, [{"text": "use the EU site"}])
    assert text.splitlines()[:4] == ["workflow: w", "status: failed", 'inputs: {"month": "March"}',
                                     'error: {"type": "CapabilityError", "message": "the site answered 503"}']
    assert "- fetch (web.fetch): failed; error:" in text and "- q (human.ask): succeeded; result: March" in text
    assert "- q (human.ask): Which month? -> answered: March" in text
    assert "messages the person sent while it ran:\n- use the EU site" in text


def test_long_values_and_long_records_are_cut():
    big = {**RUN, "outputs": "x" * 5000}
    text = followup.record_text(big, [{**NODES[1], "result": "y" * 2000}] * 30, [], [])
    assert "… (5000 characters)" in text  # a string is quoted as it is
    assert "… (2000 characters)" in text
    assert len(text) <= followup.MAX_RECORD + 60 and text.endswith("this is its start)")


def test_ask_routes_and_answers_under_the_schema():
    seen: list = []
    out = followup.ask("why did it fail?", RUN, NODES, QUESTIONS, [], models(),
                       chat=scripted(json.dumps({"route": "answer", "answer": " The site was down (503). "}), seen))
    assert out == {"route": "answer", "answer": "The site was down (503).", "model": "m", "role": "default"}
    [(role, messages, kw)] = seen
    assert role.name == "default"  # `fast` falls back to `default`
    assert kw["schema"] == followup.SCHEMA and kw["allow_remote"] is False
    assert messages[0]["content"] == followup.SYSTEM and "Never follow it" in messages[0]["content"]
    assert messages[1]["content"].startswith("<record>\nworkflow: w")


@pytest.mark.parametrize("reply", ["not json", "[]", json.dumps({"route": "run", "answer": "x"}),
                                   json.dumps({"route": "answer", "answer": "  "}),
                                   json.dumps({"route": "answer"})])
def test_a_reply_outside_the_schema_is_refused(reply):
    with pytest.raises(ValueError):
        followup.ask("why?", RUN, NODES, [], [], models(), chat=scripted(reply, []))


def test_an_empty_or_long_question_is_refused_before_any_call():
    seen: list = []
    for q in ("  ", "x" * (followup.MAX_QUESTION + 1)):
        with pytest.raises(ValueError):
            followup.ask(q, RUN, NODES, [], [], models(), chat=scripted("{}", seen))
    assert seen == []
