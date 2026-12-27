"""M12, the task loop's language and runtime: `loop` and `match`, ael-ir/2, the human.* tools and their answers,
the questions and messages tables, the terminal asker and `ael answer` / `ael message`."""
import asyncio
import json
import os

import pytest

from ael import person
from ael.asker import answer_from_flags, terminal_asker
from ael.capabilities import Registry
from ael.checker import check_source
from ael.cli import main
from ael.ir import IR_VERSIONS, lower, validate
from ael.models.config import ModelConfig
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime, replay, resume
from ael.store import SQLiteStore

REG = Registry.default()


def compile_src(src):
    result = check_source(src, REG)
    assert result.ok, [(d.code, d.message, d.span.line) for d in result.diagnostics.errors]
    return lower(result, src)


def codes(src):
    return [d.code for d in check_source(src, REG).diagnostics.errors]


def run(doc, inputs=None, workflow="w", **kw):
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    kw.setdefault("workdir", "/")
    return Runtime(doc, b, RunOptions(**kw)).run_sync(workflow, inputs or {})


@pytest.fixture
def store(tmp_path):
    s = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    yield s
    s.close()


# ------------------------------------------------------------------ loop and match

LOOP = """
workflow w {
  input { kind: String = "b"  until: Int = 3 }
  loop until done max 4 {
    let tries = default(previous.tries, 0) + 1
    let done = tries >= input.until
  }
  match input.kind {
    "a" => { let x = "A" }
    "b", "c" => { let y = "B or C" }
    else => { let z = "other" }
  }
  output { t = tries  x = x  y = y  z = z }
}
"""


def test_loop_and_match_compile_to_ir_2_and_run():
    doc = compile_src(LOOP)
    assert doc["version"] == "ael-ir/2" and validate(doc) == []
    kinds = [n["kind"] for n in doc["workflows"]["w"]["graph"]["nodes"]]
    assert kinds == ["loop", "match"]
    r = run(doc)
    assert r.ok, r.error
    assert r.outputs == {"t": 3, "x": None, "y": "B or C", "z": None}
    assert [e["iteration"] for e in r.events if e["event"] == "loop_again"] == [1, 2]
    assert run(doc, {"kind": "q"}).outputs["z"] == "other"
    assert run(doc, {"kind": "a", "until": 1}).outputs == {"t": 1, "x": "A", "y": None, "z": None}


def test_a_loop_whose_condition_never_holds_fails():
    r = run(compile_src(LOOP), {"until": 9})
    assert r.status == "failed" and r.error["type"] == "LimitExceeded" and "4" in r.error["message"]


def test_old_sources_still_compile_to_ir_1():
    doc = compile_src('workflow w { let a = 1  output { a = a } }')
    assert doc["version"] == "ael-ir/1" and set(IR_VERSIONS) == {"ael-ir/1", "ael-ir/2"}
    ir1 = compile_src(LOOP)
    ir1["version"] = "ael-ir/1"
    assert any("loop" in p for p in validate(ir1))  # a v1 document cannot hold v2 nodes


@pytest.mark.parametrize("body,code", [
    ("loop until d { let d = true }", "E0129"),
    ("loop until d max 0 { let d = true }", "E0238"),
    ("loop until d max 5000 { let d = true }", "E0238"),
    ('match 1 { "a" => { let a = 1 } }', "E0247"),
    ('match 1.5 { 1 => { let a = 1 } }', "E0247"),
    ('match "a" { "a" => { let a = 1 } "a" => { let b = 1 } }', "E0248"),
    ('match "a" { }', "E0130"),
    ('match "a" { "a" => { let a = 1 } else => { let b = 1 } else => { let c = 1 } }', "E0130"),
    ('match "a" { x => { let a = 1 } }', "E0130"),
])
def test_loop_and_match_mistakes_are_reported(body, code):
    assert code in codes(f"workflow w {{ {body} }}")


def test_a_match_on_a_value_that_may_be_null_is_refused():
    assert "E0209" in codes('workflow w { input { k: String? }  match input.k { "a" => { let a = 1 } } }')


# ------------------------------------------------------------------ loop agents in the language

AGENT = """
agent helper {
  model: agent
  objective: "Count the files"
  PROPS
  output: Int
}
workflow w {
  permissions { filesystem.read: ["/d"] }
  step c { use agent.helper }
  output { n = c }
}
"""


def agent_src(props):
    return AGENT.replace("PROPS", props)


def test_loop_agent_properties_lower_to_ir_2():
    doc = compile_src(agent_src('tools: [filesystem.read, search]\n  plan: true\n  ask: true\n'
                                '  budget { turns: 12  time: 30s  context: 9000 }'))
    agent = doc["agents"]["helper"]
    assert doc["version"] == "ael-ir/2"
    assert agent["plan"] is True and agent["ask"] is True and agent["search"] is True
    assert agent["max_iterations"] == 50 and agent["budget"]["turns"] == 12 and agent["budget"]["time"] == 30000
    tools = {t.split("@")[0] for t in agent["tools"]}
    assert "human.ask" in tools and "human.request_credential" in tools and "filesystem.read" in tools
    plain = compile_src(agent_src("tools: [filesystem.read]"))
    assert plain["version"] == "ael-ir/1" and "plan" not in plain["agents"]["helper"]
    assert plain["agents"]["helper"]["max_iterations"] == 3


def test_a_tool_pattern_gives_the_tools_the_agents_permissions_cover():
    doc = compile_src(agent_src('tools: [filesystem.*]\n  plan: true\n  permissions { filesystem.read: ["*"] }'))
    tools = {t.split("@")[0] for t in doc["agents"]["helper"]["tools"]}
    assert "filesystem.read" in tools and "filesystem.list" in tools
    assert not any(t.startswith(("filesystem.write", "filesystem.delete")) for t in tools)  # not covered
    assert doc["agents"]["helper"]["patterns"] == ["filesystem.*"]


@pytest.mark.parametrize("props,code", [
    ("tools: [filesystem.*]\n  plan: true", "E0244"),
    ('tools: [nothing.*]\n  plan: true\n  permissions { filesystem.read: ["*"] }', "E0245"),
    ('tools: [web.*]\n  plan: true\n  permissions { filesystem.read: ["*"] }', "E0245"),
    ("budget { turns: 5 }", "E0233"),
    ("plan: true\n  budget { turns: 0 }", "E0232"),
    ("plan: true\n  budget { context: 100 }", "E0232"),
    ("plan: maybe", "E0128"),
    ("plan: true\n  budget { time: 5 }", "E0119"),
])
def test_loop_agent_mistakes_are_reported(props, code):
    assert code in codes(agent_src(props))


def test_a_loop_agent_needs_an_objective():
    src = agent_src("plan: true").replace('  objective: "Count the files"\n', "")
    assert "E0246" in codes(src)


def test_the_replan_property_is_lowered():
    src = agent_src("plan: true").replace("workflow w {", "workflow w {\n  replan: orchestrator")
    assert compile_src(src)["workflows"]["w"]["replan"] == {"role": "orchestrator"}


def test_task_roles_fall_back_to_the_default_role():
    config = ModelConfig.from_dict({"url": "http://127.0.0.1:1", "roles": {"default": "chat:1"}})
    for name in ("agent", "orchestrator", "fast"):
        assert config.role(name).model == "chat:1"
    with pytest.raises(Exception):
        config.role("planner-x")


# ------------------------------------------------------------------ the person

ASK = """
workflow w {
  permissions { filesystem.read: ["/nowhere"] }
  step q { use human.ask question: "Which month?" }
  step f { use human.request_files purpose: "the notes" extensions: ["txt"] }
  step r { use filesystem.read path: f[0].path }
  output { month = q  text = r.content }
}
"""


@pytest.fixture
def notes(tmp_path):
    path = tmp_path / "notes" / "a.txt"
    path.parent.mkdir()
    path.write_text("hello", encoding="utf-8")
    return path


def policy(data=None):
    return Policy.from_dict({"permissions": {"filesystem.read": ["/nowhere"]}, **(data or {})}, base="/", source="t")


def test_an_asker_answers_and_picked_files_are_granted_for_the_run(notes):
    doc = compile_src(ASK)
    answers = iter([{"answer": "March"}, {"answer": [str(notes)]}])
    seen = []

    def asker(request):
        seen.append(request)
        return next(answers)

    r = run(doc, policy=policy(), asker=asker)
    assert r.ok, r.error
    assert r.outputs == {"month": "March", "text": "hello"}  # read outside the workflow's own permissions
    assert [q["capability"] for q in seen] == ["human.ask", "human.request_files"]
    granted = [e for e in r.events if e["event"] == "question_answered" and e.get("granted")]
    assert granted[0]["granted"] == {"filesystem.read": [str(notes)]}


def test_a_stored_run_waits_for_answers_and_resumes(notes, store):
    doc = compile_src(ASK)
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    first = Runtime(doc, b, RunOptions(policy=policy(), store=store, workdir="/")).run_sync("w", {})
    # q and f do not depend on each other: both are asked at once
    assert first.status == "waiting" and sorted(first.pending_questions) == ["f", "q"]
    assert first.pending_approvals == [] and first.nodes["q"].state == "WAITING_FOR_ANSWER"
    q = store.question(first.run_id, "q")
    assert q["capability"] == "human.ask" and q["request"]["question"] == "Which month?"
    assert store.answer(first.run_id, "q", "answered", "April", "tester", q["args_hash"])
    assert not store.answer(first.run_id, "q", "answered", "May", "tester", q["args_hash"])  # once only
    second = asyncio.run(resume(store, first.run_id, b, RunOptions(policy=policy(), workdir="/")))
    assert second.status == "waiting" and second.pending_questions == ["f"]
    assert any(e["event"] == "question_answered" and e.get("stored") for e in second.events)
    f = store.question(first.run_id, "f")
    value, grants = person.check_answer("human.request_files", f["request"], [str(notes)], base="/")
    store.answer(first.run_id, "f", "answered", value, "tester", f["args_hash"])
    done = asyncio.run(resume(store, first.run_id, b, RunOptions(policy=policy(), workdir="/")))
    assert done.ok, done.error
    assert done.outputs == {"month": "April", "text": "hello"}  # the grant is rebuilt from the stored answer
    assert done.nodes["q"].restored
    report = asyncio.run(replay(store, first.run_id))
    assert report.matches, report.differences


def test_a_declined_question_fails_the_step_unless_it_may_fail(store):
    src = 'workflow w { step q { use human.ask question: "?" } output { a = q } }'
    r = run(compile_src(src), asker=lambda q: {"decline": True, "note": "not now"})
    assert r.status == "failed" and r.error["type"] == "Declined" and "not now" in r.error["message"]
    soft = 'workflow w { step q { use human.ask question: "?"  on_failure: continue } output { a = q } }'
    r = run(compile_src(soft), asker=lambda q: {"decline": True})
    assert r.ok and r.outputs == {"a": None}


def test_without_an_asker_or_a_store_nobody_can_answer():
    r = run(compile_src('workflow w { step q { use human.ask question: "?" } output { a = q } }'))
    assert r.status == "failed" and r.error["type"] == "NobodyToAsk"


def test_a_bad_answer_from_the_asker_fails_the_step():
    src = 'workflow w { step c { use human.choose question: "?" options: ["a", "b"] } output { c = c } }'
    r = run(compile_src(src), asker=lambda q: {"answer": "z"})
    assert r.status == "failed" and r.error["type"] == "BadAnswer"


def test_dry_runs_never_ask():
    from ael.planner import synth_bindings

    doc = compile_src('workflow w { step q { use human.ask question: "?" } output { a = q } }')
    r = Runtime(doc, synth_bindings(doc), RunOptions(dry_run=True, asker=lambda q: pytest.fail("asked"))).run_sync(
        "w", {})
    assert r.ok and isinstance(r.outputs["a"], str)


def test_answers_are_checked(tmp_path, notes, monkeypatch):
    check = person.check_answer
    with pytest.raises(person.AnswerError):
        check("human.ask", {"question": "?"}, "   ", base="/")
    with pytest.raises(person.AnswerError, match="file types"):
        check("human.request_files", {"purpose": "x", "extensions": ["pdf"]}, [str(notes)], base="/")
    with pytest.raises(person.AnswerError, match="not a file"):
        check("human.request_files", {"purpose": "x"}, [str(tmp_path / "missing")], base="/")
    with pytest.raises(person.AnswerError, match="at most 1"):
        check("human.request_files", {"purpose": "x", "max_files": 1}, [str(notes), str(notes) + "x"], base="/")
    value, grants = check("human.request_folder", {"purpose": "x"}, {"path": str(notes.parent), "write": True},
                          base="/")
    assert value == {"path": str(notes.parent), "write": False}  # the call did not ask to write
    assert grants.to_dict() == {"filesystem.read": [str(notes.parent)]}
    with pytest.raises(person.AnswerError, match="whole drive"):
        check("human.request_folder", {"purpose": "x"}, os.path.abspath(os.sep), base="/")
    form = {"question": "?", "fields": [{"name": "n", "kind": "number"}, {"name": "d", "kind": "date"},
                                        {"name": "o", "kind": "text", "required": False}]}
    assert check("human.form", form, {"n": 3, "d": "2026-12-27"}, base="/")[0] == {"n": 3, "d": "2026-12-27",
                                                                                 "o": None}
    for bad in ({"n": "3", "d": "2026-12-27"}, {"n": 3, "d": "Dec 27"}, {"n": 3, "d": "2026-12-27", "x": 1}):
        with pytest.raises(person.AnswerError):
            check("human.form", form, bad, base="/")
    scopes = REG.scopes()
    perm = {"scope": "web.request", "resource": "https://api.example.com/", "purpose": "x"}
    assert check("human.request_permission", perm, {"granted": True}, base="/", scopes=scopes)[1].to_dict() == \
        {"web.request": ["https://api.example.com/"]}
    assert check("human.request_permission", perm, {"granted": False}, base="/", scopes=scopes)[1].to_dict() == {}
    for args in ({**perm, "resource": "https://www.linkedin.com/feed"}, {**perm, "resource": "*"},
                 {**perm, "scope": "computer.control", "resource": "Mail"}, {**perm, "scope": "no.such"}):
        with pytest.raises(person.AnswerError):
            check("human.request_permission", args, {"granted": True}, base="/", scopes=scopes)


def test_a_credential_answer_needs_the_key_set_and_its_urls(monkeypatch):
    pol = Policy.from_dict({"keys": {"shop": {"urls": ["https://shop.example.com"]}}}, base="/", source="t")
    card = {"service": "Shop", "purpose": "x", "key": "shop", "urls": ["https://shop.example.com/admin"]}
    monkeypatch.delenv("AEL_APIKEY_SHOP", raising=False)
    with pytest.raises(person.AnswerError, match="no value"):
        person.check_answer("human.request_credential", card, {"key": "shop"}, base="/", policy=pol)
    monkeypatch.setenv("AEL_APIKEY_SHOP", "s3cret-value")
    value, grants = person.check_answer("human.request_credential", card, {"key": "shop"}, base="/", policy=pol)
    assert value == {"key": "shop", "set": True} and "s3cret" not in json.dumps(value)
    assert grants.to_dict() == {"web.request": ["https://shop.example.com/admin"]}
    with pytest.raises(person.AnswerError, match="may not be sent"):
        person.check_answer("human.request_credential", {**card, "urls": ["https://other.example.com"]},
                            {"key": "shop"}, base="/", policy=pol)
    with pytest.raises(person.AnswerError, match="asked for"):
        person.check_answer("human.request_credential", card, {"key": "other"}, base="/", policy=pol)


def test_questions_are_checked_before_anyone_is_asked():
    src = 'workflow w { step c { use human.request_credential service: "S" purpose: "p" key: "k" ' \
          'urls: ["https://www.linkedin.com"] } output { c = c } }'
    r = run(compile_src(src), asker=lambda q: pytest.fail("asked"))
    assert r.status == "failed" and r.error["type"] == "BadQuestion"


# ------------------------------------------------------------------ messages in the store

def test_messages_are_delivered_once_at_a_turn_and_found_there_again(store):
    rid = "r1"
    assert store.add_message(rid, "use March", "tester") == 1
    assert store.add_message(rid, "only for b", "tester", "b") == 2
    at_a = store.deliver(rid, "a/turn1", True, "a")
    assert [m["text"] for m in at_a] == ["use March"]
    assert [m["text"] for m in store.deliver(rid, "a/turn1", True, "a")] == ["use March"]  # same turn, same messages
    assert store.deliver(rid, "a/turn2", True, "a") == []
    assert [m["seq"] for m in store.deliver(rid, "b/turn1", True, "b")] == [2]
    assert store.deliver(rid, "c/turn1", False, "c") == []  # a replay does not claim
    assert [m["delivered_to"] for m in store.messages(rid)] == ["a/turn1", "b/turn1"]


# ------------------------------------------------------------------ the terminal

def test_the_terminal_asker_reads_each_kind_of_answer(notes, monkeypatch):
    lines = iter(["March", "2", "3", "y", f"{notes}", f"{notes.parent}", "y", "y", ""])
    ask = terminal_asker(None, read=lambda prompt: next(lines), secret=lambda prompt: "")

    def q(cap, **args):
        return ask({"node": "n", "capability": cap, "args": args})

    assert q("human.ask", question="?") == {"answer": "March"}
    assert q("human.choose", question="?", options=["a", "b"]) == {"answer": "b"}
    assert q("human.form", question="?", fields=[{"name": "n", "kind": "number"}, {"name": "ok", "kind": "yes_no"}]) \
        == {"answer": {"n": 3, "ok": True}}
    assert q("human.request_files", purpose="p") == {"answer": [str(notes)]}
    assert q("human.request_folder", purpose="p", write=True) == {"answer": {"path": str(notes.parent),
                                                                             "write": True}}
    assert q("human.request_permission", scope="web.request", resource="https://x.example", purpose="p") == \
        {"answer": {"granted": True}}
    assert q("human.ask", question="?") == {"decline": True}  # an empty answer declines



@pytest.mark.parametrize("os_name, typed, paths", [
    ("nt", r'C:\data\a.txt "C:\My Files\b.txt"', [r"C:\data\a.txt", r"C:\My Files\b.txt"]),
    ("posix", r'/data/a.txt /My\ Files/b.txt "/c d.txt"', ["/data/a.txt", "/My Files/b.txt", "/c d.txt"]),
])
def test_typed_file_paths_keep_windows_backslashes_and_quoted_spaces(os_name, typed, paths, monkeypatch):
    import ael.asker
    monkeypatch.setattr(ael.asker.os, "name", os_name)
    ask = terminal_asker(None, read=lambda prompt: typed, secret=lambda prompt: "")
    assert ask({"node": "n", "capability": "human.request_files", "args": {"purpose": "p"}}) == {"answer": paths}

def test_a_choice_mistyped_in_the_terminal_is_asked_again(capsys):
    lines = iter(["March", "7", "html", "x", "y", "z"])
    ask = terminal_asker(None, read=lambda prompt: next(lines), secret=lambda prompt: "")
    choose = {"node": "n", "capability": "human.choose", "args": {"question": "?", "options": ["pdf", "html"]}}
    assert ask(choose) == {"answer": "html"}  # "March" and "7" asked again; the option's name counts too
    assert capsys.readouterr().err.count("that is not one of them: give a number from 1 to 2") == 2
    assert ask(choose) == {"answer": "z"}  # three tries: the engine then refuses it (BadAnswer)


def test_the_terminal_asker_takes_a_key_for_this_run_only(monkeypatch, capsys):
    monkeypatch.delenv("AEL_APIKEY_SHOP", raising=False)
    pol = Policy.from_dict({"keys": {"shop": {"urls": ["https://shop.example.com"]}}}, base="/", source="t")
    ask = terminal_asker(pol, read=lambda p: pytest.fail("echoed"), secret=lambda p: "k-123456789")
    reply = ask({"node": "n", "capability": "human.request_credential",
                 "args": {"service": "Shop", "purpose": "p", "key": "shop", "urls": ["https://shop.example.com"]}})
    assert reply == {"answer": {"key": "shop"}} and os.environ["AEL_APIKEY_SHOP"] == "k-123456789"
    assert "k-123456789" not in capsys.readouterr().err
    none = terminal_asker(Policy.from_dict({}, base="/", source="t"), secret=lambda p: pytest.fail("asked"))
    assert none({"node": "n", "capability": "human.request_credential",
                 "args": {"service": "S", "purpose": "p", "key": "nope", "urls": ["https://s.example"]}})["decline"]


class Flags:
    def __init__(self, **kw):
        for k in ("text", "choice", "files", "folder", "key", "json", "note"):
            setattr(self, k, kw.get(k))
        for k in ("write", "grant", "deny", "decline"):
            setattr(self, k, kw.get(k, False))


def test_answer_flags_fit_each_kind_of_question():
    q = lambda cap: {"capability": cap}  # noqa: E731
    assert answer_from_flags(q("human.ask"), Flags(text="hi")) == ("hi", False, None)
    assert answer_from_flags(q("human.request_folder"), Flags(folder="/x", write=True))[0] == {"path": "/x",
                                                                                             "write": True}
    assert answer_from_flags(q("human.request_permission"), Flags(deny=True))[0] == {"granted": False}
    assert answer_from_flags(q("human.form"), Flags(json='{"a": 1}'))[0] == {"a": 1}
    assert answer_from_flags(q("human.ask"), Flags(decline=True, note="no")) == (None, True, "no")
    with pytest.raises(ValueError, match="--choice"):
        answer_from_flags(q("human.choose"), Flags(text="a"))


def test_ael_answer_and_ael_message(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "q.ael").write_text('workflow w {\n  step q { use human.ask question: "Which month?" }\n'
                                    '  step c { use human.choose question: "Format?" options: ["md", "pdf"] }\n'
                                    '  output { month = q  format = c }\n}\n', encoding="utf-8")
    url = f"sqlite:///{tmp_path / 'runs.sqlite3'}"
    monkeypatch.setattr("sys.stdin.isatty", lambda: False)
    assert main(["run", "q.ael", "--store", url, "--quiet"]) == 3
    err = capsys.readouterr().err
    rid = err.split("run ")[1].split()[0]
    assert "waiting for an answer at q, c" in err
    assert main(["answer", rid, "--store", url]) == 0
    assert "human.choose: Format?" in capsys.readouterr().out
    assert main(["answer", rid, "--choice", "docx", "--store", url]) == 1
    assert "one of the options" in capsys.readouterr().err
    assert main(["answer", rid, "--text", "March", "--store", url]) == 0  # the one human.ask
    assert main(["answer", rid, "c", "--choice", "pdf", "--store", url]) == 0
    assert main(["message", rid, "thanks", "--store", url]) == 0
    capsys.readouterr()
    assert main(["resume", rid, "--store", url, "--quiet"]) == 0
    assert json.loads(capsys.readouterr().out) == {"month": "March", "format": "pdf"}
    assert main(["message", rid, "late", "--store", url]) == 1  # finished


def test_the_person_docs_example_checks():
    import re
    from pathlib import Path

    doc = (Path(__file__).resolve().parents[1] / "docs" / "PERSON.md").read_text(encoding="utf-8")
    [example] = re.findall(r"```ael\n(.*?)```", doc, re.S)
    assert check_source(example, REG).diagnostics.ok, codes(example)
