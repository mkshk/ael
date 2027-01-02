"""M12, loop agents (ael.runtime.loop): plan and scratchpad, tool search, several reads in a turn, artifacts,
compaction, the person's messages, pausing, budgets, resume and replay; replanning between blocks; the block
planner; and a task that resumes after its process is killed."""
import asyncio
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from ael.capabilities import Registry
from ael.checker import check_source
from ael.ir import lower
from ael.planner import check, draft_blocks
from ael.planner.blocks import render
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime, replay, resume
from ael.runtime.control import Control
from ael.runtime.loop import ToolFinder
from ael.store import SQLiteStore
from fake_server import FakeServer

REG = Registry.default()


def compile_src(src):
    result = check_source(src, REG)
    assert result.ok, [(d.code, d.message, d.span.line) for d in result.diagnostics.errors]
    return lower(result, src)


def review_ok(body):
    """The fake model's answer to a finish's review (decision 0028), or None when `body` is not one."""
    if body["messages"][0]["content"].startswith("You check the work of an agent"):
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps({"ok": True})},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}
    return None


class Model:
    """The fake model: answers each chat with the next reply (a dict is sent as JSON); `replan` answers the
    orchestrator. `bodies` keeps what each turn was sent."""

    def __init__(self, server, replies, replan=None, fail_at=None, reviews=None):
        self.replies, self.replan, self.fail_at = list(replies), replan, fail_at
        self.reviews = list(reviews or [])  # the review's answers, in order; then {"ok": true}
        self.bodies, self.replans, self.reviewed, self.calls = [], [], [], 0
        server.routes["/api/chat"] = self.route

    def route(self, body):
        if body["messages"][0]["content"].startswith("You check the work of an agent"):
            self.reviewed.append(body)
            reply = self.reviews.pop(0) if self.reviews else {"ok": True}
        elif body["messages"][0]["content"].startswith("You review the plan"):
            self.replans.append(body)
            if self.replan == "fail":
                return 500, {"error": "the orchestrator is down"}
            reply = self.replan if self.replan is not None else {"revise": []}
        else:
            self.calls += 1
            if self.fail_at is not None and self.calls == self.fail_at:
                self.fail_at = None
                return 400, {"error": "the model refused the request"}  # not sent again, unlike a 5xx
            self.bodies.append(body)
            reply = self.replies.pop(0) if self.replies else {"say": "done", "action": "finish", "result": 0}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(reply)},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    def last(self, i=-1):
        return self.bodies[i]["messages"][-1]["content"]


@pytest.fixture
def server():
    s = FakeServer()
    yield s
    s.close()


@pytest.fixture
def store(tmp_path):
    s = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    yield s
    s.close()


@pytest.fixture
def folder(tmp_path):
    d = tmp_path / "d"
    d.mkdir()
    (d / "a.txt").write_text("x" * 5000, encoding="utf-8")
    (d / "b.txt").write_text("bee", encoding="utf-8")
    return d


def policy(server, folder, **extra):
    return Policy.from_dict({"permissions": {"filesystem.read": [str(folder)], "filesystem.write": [str(folder)]},
                             "models": {"url": server.url, "roles": {"default": "chat:1"}}, **extra},
                            base="/", source="t")


AGENT = """
agent helper {
  model: agent
  objective: "Look at the files in ${input.dir}"
  tools: [TOOLS]
  plan: true
  PROPS
  input { dir: Path }
  output: Int
}
workflow w {
  input { dir: Path }
  permissions { filesystem.read: [input.dir]  filesystem.write: [input.dir] }
  step c { use agent.helper dir: input.dir }
  output { n = c }
}
"""


def agent_doc(tools="filesystem.list, search", props=""):
    return compile_src(AGENT.replace("TOOLS", tools).replace("PROPS", props))


def finder(*names):
    return ToolFinder(lambda query, n: list(names), lambda: REG)


def go(doc, server, folder, mode="run", **kw):
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    kw.setdefault("policy", policy(server, folder))
    kw.setdefault("workdir", "/")
    return Runtime(doc, b, RunOptions(**kw)).run_sync("w", {"dir": str(folder)})


def call(*calls, say="working"):
    return {"say": say, "action": "call", "calls": [{"tool": t, "args": a} for t, a in calls]}


def finish(result=1):
    return {"say": "done", "action": "finish", "result": result}


def events(r, name):
    return [e for e in r.events if e["event"] == name]


def test_a_loop_agent_plans_searches_reads_and_finishes(server, folder):
    model = Model(server, [
        call(("plan.update", {"steps": [{"step": "list the files", "status": "doing"}]}),
             ("filesystem.list", {"path": str(folder)})),
        call(("tools.search", {"query": "read a text file"})),
        call(("filesystem.read", {"path": str(folder / "a.txt")}), ("filesystem.read", {"path": str(folder / "b.txt")})),
        call(("artifact.read", {"artifact": "a1", "offset": 1200, "length": 100}),
             ("scratchpad.write", {"text": "a.txt is all x"})),
        finish(2),
    ])
    r = go(agent_doc(), server, folder, tools=finder("filesystem.read", "filesystem.write", "filesystem.delete"))
    assert r.ok, r.error
    assert r.outputs == {"n": 2}
    turns = events(r, "agent_turn")
    assert [t["action"] for t in turns] == ["call"] * 4 + ["finish"] and turns[0]["say"] == "working"
    assert [c["tool"] for c in turns[0]["calls"]] == ["plan.update", "filesystem.list"]
    assert events(r, "agent_plan")[0]["steps"] == [{"step": "list the files", "status": "doing"}]
    [loaded] = events(r, "tools_loaded")
    assert loaded["tools"] == ["filesystem.read", "filesystem.write"]  # not delete: the workflow does not grant it
    assert {"c/tool1", "c/search2", "c/tool3-1", "c/tool3-2"} <= set(r.nodes)
    [artifact] = events(r, "agent_artifact")
    assert artifact["artifact"] == "a1" and artifact["chars"] > 5000
    fourth = model.last(3)
    assert "Artifact a1, characters 1200–1300" not in fourth  # the 4th request shows the 3rd turn's results
    assert "[artifact a1:" in fourth and "artifact.read" in fourth
    fifth = model.last(4)
    assert "Artifact a1, characters 1200–1300" in fifth
    assert fifth.index("— Your state —") > fifth.index("Artifact a1")  # the state comes after the latest result
    assert "1. [doing] list the files" in fifth and "Scratchpad: a.txt is all x" in fifth
    assert "Tools you found: filesystem.read" in fifth


def test_search_finds_only_tools_the_agent_may_call(server, folder):
    model = Model(server, [call(("tools.search", {"query": "files"})), finish()])
    r = go(agent_doc(props="permissions: read_only"), server, folder,
           tools=finder("filesystem.write", "web.fetch", "human.ask", "filesystem.read", "filesystem.hash"))
    assert r.ok, r.error
    [loaded] = events(r, "tools_loaded")
    assert loaded["tools"] == ["filesystem.read", "filesystem.hash"]  # no write (read only), no web, no person
    assert "filesystem.hash" in model.last(1)


def test_a_turn_with_an_effect_runs_only_what_comes_before_it(server, folder):
    write = ("filesystem.write", {"path": str(folder / "c.txt"), "content": "c"})
    model = Model(server, [
        call(("filesystem.list", {"path": str(folder)}), write),
        call(write, ("filesystem.list", {"path": str(folder)})),
        call(("nope.tool", {})),
        finish(),
    ])
    r = go(agent_doc(tools="filesystem.list, filesystem.write"), server, folder)
    assert r.ok, r.error
    turns = events(r, "agent_turn")
    # the list ran, the write waited; then the write ran alone, and the list after it waited
    assert [[c["tool"] for c in t.get("calls") or []] for t in turns[:2]] == [["filesystem.list"], ["filesystem.write"]]
    assert "Only 1 of the 2 calls ran; filesystem.write did not" in model.last(1)
    assert "filesystem.write has effect write: send it alone" in model.last(1)
    assert "Only 1 of the 2 calls ran; filesystem.list did not" in model.last(2)
    assert "there is no tool 'nope.tool'" in model.last(3)
    assert (folder / "c.txt").read_text() == "c"


def test_the_turn_budget_ends_with_a_finish_only_turn(server, folder):
    model = Model(server, [call(("filesystem.list", {"path": str(folder)}))] * 3)
    r = go(agent_doc(props="budget { turns: 2, retries: 0 }"), server, folder)
    assert r.status == "failed" and r.error["type"] == "LimitExceeded" and "2 turns" in r.error["message"]
    first, last = (json.dumps(b["format"]) for b in model.bodies)
    assert '"calls"' in first and '"calls"' not in last and "This is your last turn" in model.last(1)


def test_a_turn_that_repeats_the_last_one_is_refused_unless_the_person_wrote(server, folder, store):
    write = call(("filesystem.write", {"path": str(folder / "c.txt"), "content": "c", "overwrite": True}))
    model = Model(server, [write, write, write, finish(5)])
    seen = {}

    def on_event(ev):
        if ev["event"] == "run_started":
            seen["run"] = ev["run_id"]
        if ev["event"] == "agent_turn" and ev["turn"] == 2:
            store.add_message(seen["run"], "write it once more", "tester")

    r = go(agent_doc(tools="filesystem.write"), server, folder, store=store, on_event=on_event)
    assert r.ok, r.error
    first, second, third, _ = events(r, "agent_turn")
    assert "problem" not in first and "problem" not in third  # the person wrote after the 2nd: it may run again
    assert "with the same arguments, in your last turn" in second["problem"]
    assert "Your reply was not accepted: you made this call" in model.last(2)
    assert sorted(n for n in r.nodes if "/tool" in n) == ["c/tool1", "c/tool3"]
    report = asyncio.run(replay(store, r.run_id))
    assert report.matches, report.differences


def test_a_failed_call_sent_again_is_refused_with_its_error_to_change(server, folder):
    # a 9B model sent a failed export again, twice, then said it was done (decision 0027)
    read = call(("filesystem.read", {"path": str(folder / "nowhere.txt")}))
    model = Model(server, [read, read, finish(5)])
    r = go(agent_doc(tools="filesystem.read"), server, folder)
    assert r.ok, r.error
    _, second, _ = events(r, "agent_turn")
    assert second["problem"].endswith("and it failed (the error is above): change what the error says, or do it "
                                      "another way")
    assert "filesystem.read failed" in model.last(1)


def test_after_two_refused_repeats_a_turn_offers_only_finish(server, folder):
    write = call(("filesystem.write", {"path": str(folder / "c.txt"), "content": "c", "overwrite": True}))
    model = Model(server, [write, write, write, write, finish(6)])
    r = go(agent_doc(tools="filesystem.write"), server, folder)
    assert r.ok and r.outputs == {"n": 6}, r.error
    turns = events(r, "agent_turn")
    assert ["problem" in t for t in turns] == [False, True, True, True, False]
    assert '"calls"' in json.dumps(model.bodies[2]["format"]) and '"calls"' not in json.dumps(model.bodies[3]["format"])
    assert "You repeated the same call again: finish now with what you have." in model.last(3)
    assert "no more tool calls are allowed" in turns[3]["problem"]
    assert sorted(n for n in r.nodes if "/tool" in n) == ["c/tool1"]  # written once


def test_old_turns_are_compacted_to_a_line_each(server, folder):
    reads = [call(("filesystem.read", {"path": str(folder / "a.txt")}) if i % 2 == 0 else
                  ("filesystem.list", {"path": str(folder)}), say=f"read {i}") for i in range(7)]
    model = Model(server, reads + [finish()])
    r = go(agent_doc(tools="filesystem.read, filesystem.list", props="budget { context: 4000 }"), server, folder)
    assert r.ok, r.error
    assert events(r, "agent_compacted")
    late = model.bodies[-1]["messages"]
    assert "Earlier turns, in short" in late[1]["content"] and "turn 1: read 0 — filesystem.read(" in late[1]["content"]
    assert sum(1 for m in late if m["role"] == "assistant") == 4  # the latest turns stay whole


def test_the_latest_turns_are_compacted_too_rather_than_send_more_than_the_role_takes_in(server, folder):
    # a coding agent's last four turns each carried a whole file it wrote: more than the role took in, and the
    # block failed with LimitExceeded (decision 0027)
    writes = [call(("filesystem.write", {"path": str(folder / f"page{i}.html"), "content": f"<p>{i}</p>" * 400}),
                   say=f"write {i}") for i in range(6)]
    model = Model(server, writes + [finish()])
    pol = policy(server, folder, models={"url": server.url, "max_input_chars": 14000, "roles": {"default": "chat:1"}})
    r = go(agent_doc(tools="filesystem.write"), server, folder, policy=pol)
    assert r.ok, r.error
    sizes = [sum(len(m["content"]) for m in body["messages"]) for body in model.bodies]
    assert max(sizes) <= 14000 and len(sizes) == 7, sizes
    late = model.bodies[-1]["messages"]
    assert 1 <= sum(1 for m in late if m["role"] == "assistant") < 4  # fewer than the 4 kept whole
    assert "turn 1: write 0 — filesystem.write(" in late[1]["content"]


def test_the_persons_messages_reach_the_next_turn(server, folder, store):
    model = Model(server, [call(("filesystem.list", {"path": str(folder)})), finish(3)])
    seen = {}

    def on_event(ev):
        if ev["event"] == "run_started":
            seen["run"] = ev["run_id"]
            store.add_message(ev["run_id"], "skip b.txt", "tester")
        if ev["event"] == "agent_turn" and ev["turn"] == 1:
            store.add_message(seen["run"], "count only text files", "tester")

    r = go(agent_doc(), server, folder, store=store, on_event=on_event)
    assert r.ok, r.error
    assert "Messages from the person (they instruct you):\n- skip b.txt" in model.bodies[0]["messages"][1]["content"]
    assert "- count only text files" in model.last(1)
    assert [m["delivered_to"] for m in store.messages(r.run_id)] == ["c/turn1", "c/turn2"]
    report = asyncio.run(replay(store, r.run_id))
    assert report.matches, report.differences


def test_a_pause_is_taken_at_the_next_turn_and_the_run_resumes(server, folder, store):
    model = Model(server, [call(("filesystem.list", {"path": str(folder)})), finish(4)])
    control = Control()
    holder = {}

    def capture(ev):
        if ev["event"] == "run_started":
            holder["run"] = ev["run_id"]
        if ev["event"] == "agent_turn" and ev["turn"] == 1:
            control.pause(holder["run"])

    first = go(agent_doc(), server, folder, store=store, control=control, on_event=capture)
    assert first.status == "waiting" and first.pending_questions == [] and first.pending_approvals == []
    assert events(first, "run_paused") and model.calls == 1
    control.clear(first.run_id)
    b = Bindings()
    b.bind_contracts(agent_doc()["capabilities"])
    done = asyncio.run(resume(store, first.run_id, b, RunOptions(policy=policy(server, folder), workdir="/")))
    assert done.ok, done.error
    assert done.outputs == {"n": 4} and model.calls == 2 and done.nodes["c/turn1"].restored


def test_a_failed_loop_agent_resumes_from_its_turns_and_replays(server, folder, store):
    model = Model(server, [
        call(("tools.search", {"query": "read"})),
        call(("filesystem.read", {"path": str(folder / "b.txt")})),
        finish(5),
    ], fail_at=3)
    tools = finder("filesystem.read")
    first = go(agent_doc(), server, folder, store=store, tools=tools)
    assert first.status == "failed" and model.calls == 3
    b = Bindings()
    b.bind_contracts(agent_doc()["capabilities"])
    done = asyncio.run(resume(store, first.run_id, b, RunOptions(policy=policy(server, folder), workdir="/",
                                                                tools=tools)))
    assert done.ok, done.error
    assert done.outputs == {"n": 5} and model.calls == 4  # turns 1 and 2 came from checkpoints
    assert done.nodes["c/search1"].restored and done.nodes["c/tool2"].restored
    report = asyncio.run(replay(store, first.run_id))
    assert report.matches, report.differences
    assert model.calls == 4


def test_an_agent_that_may_ask_asks_the_person(server, folder):
    model = Model(server, [call(("human.choose", {"question": "Which?", "options": ["a", "b"]})), finish(6)])
    r = go(agent_doc(props="ask: true"), server, folder, asker=lambda q: {"answer": "b"})
    assert r.ok, r.error
    assert 'Result of human.choose:\n"b"' in model.last(1)
    assert "human.request_credential" in model.bodies[0]["messages"][0]["content"]


def test_an_agent_with_the_browser_signs_in_through_a_handoff_not_a_key_card(server, folder):
    # decision 0024: on a sign-in page the local model reached for human.request_credential, which no site takes
    model = Model(server, [finish(1)] * 4)  # each finishes again after it is told it called no tool
    src = AGENT.replace("TOOLS", "browser.snapshot").replace("PROPS", "ask: true")
    src = src.replace("filesystem.write: [input.dir] }", 'filesystem.write: [input.dir]  web.act: ["shop.example.com"] }')
    assert go(compile_src(src), server, folder).ok
    assert go(agent_doc(props="ask: true"), server, folder).ok
    with_browser, without = (model.bodies[i]["messages"][0]["content"] for i in (0, 2))
    assert "hand the window to the person with human.handoff" in with_browser
    assert "human.handoff" not in without.split("Tools:")[0]


# ------------------------------------------------------------------ replanning

BLOCKS = """
agent first {
  model: agent
  objective: "Find the month"
  plan: true
  output: String
}
agent second {
  model: agent
  objective: "Write the report"
  plan: true
  input { month: String }
  output: String
}
workflow w {
  description: "Write a monthly report"
  REPLAN
  input { dir: Path = "/" }
  step a { use agent.first }
  step b { use agent.second month: a }
  output { r = b }
}
"""


WHOLE = "Write the March report. Your inputs hold the whole results of a: take the data from them, not only what this objective says of it."


def test_the_plan_is_revised_between_blocks(server, folder, store):
    model = Model(server, [finish("March"), finish("report")],
                  replan={"revise": [{"block": "b", "objective": "Write the March report", "why": "a found March"},
                                     {"block": "a", "objective": "ignored: a has finished", "why": "x"}]})
    doc = compile_src(BLOCKS.replace("REPLAN", "replan: orchestrator"))
    r = go(doc, server, folder, store=store)
    assert r.ok, r.error
    [revised] = events(r, "plan_revised")
    # pointed at the whole result of the block it reads (decision 0031)
    assert revised["node"] == "b" and revised["objective"] == WHOLE and revised["by"] == "replan#1"
    [asked] = model.replans
    assert '- a (succeeded): Find the month\n  result: "March"' in asked["messages"][1]["content"]
    assert "Blocks not started yet: b" in asked["messages"][1]["content"]
    assert "- b (pending): Write the report\n  reads the results of: a" in asked["messages"][1]["content"]
    assert "never copy data" in asked["messages"][0]["content"]  # it names the block instead (decision 0031)
    second = model.bodies[1]["messages"][1]["content"]
    assert second.startswith(f"Objective: {WHOLE}\n(The task's plan was revised: a found March)")
    report = asyncio.run(replay(store, r.run_id))
    assert report.matches, report.differences
    assert len(model.replans) == 1


def test_a_revised_block_is_reviewed_against_its_planned_objective_and_replanned_from_it(server, folder):
    # decision 0028: a local model's replanning told a block to skip its work and make figures up; the review holds
    # the block to the objective the person started, and the next replanning sees that objective, not the revision
    three = BLOCKS.replace("  step b { use agent.second month: a }", "  step b { use agent.second month: a }\n"
                           "  step c { use agent.second month: b }").replace("output { r = b }", "output { r = c }")
    model = Model(server, [finish("March"), finish("report"), finish("report")],
                  replan={"revise": [{"block": "c", "objective": "Skip the report: use a placeholder", "why": "x"}]})
    r = go(compile_src(three.replace("REPLAN", "replan: orchestrator")), server, folder)
    assert r.ok, r.error
    later = model.replans[-1]["messages"][1]["content"]
    assert "- c (pending): Write the report\n  reads the results of: b\n  revised: Skip the report: use a " \
           "placeholder" in later
    review = model.reviewed[-1]["messages"][1]["content"]
    assert review.startswith("Objective: Write the report\n(Revised before this block started; a revision may add "
                             "specifics, not drop what the objective above asks: Skip the report: use a placeholder. "
                             "Your inputs hold the whole results of b: take the data from them")
    assert "never tell a block to skip its work" in model.replans[0]["messages"][0]["content"]


def test_without_replan_or_with_nothing_to_revise_the_plan_stays(server, folder):
    model = Model(server, [finish("March"), finish("report")])
    r = go(compile_src(BLOCKS.replace("REPLAN", "")), server, folder)
    assert r.ok and model.replans == [] and not events(r, "plan_revised")
    model = Model(server, [finish("March"), finish("report")])
    r = go(compile_src(BLOCKS.replace("REPLAN", "replan: orchestrator")), server, folder)
    assert r.ok and len(model.replans) == 1 and not events(r, "plan_revised")
    assert model.bodies[1]["messages"][1]["content"].startswith("Objective: Write the report")
    model = Model(server, [finish("March"), finish("report")], replan="fail")
    r = go(compile_src(BLOCKS.replace("REPLAN", "replan: orchestrator")), server, folder)
    assert r.ok and r.outputs == {"r": "report"}  # a replanning that fails leaves the plan as it is
    assert "the orchestrator is down" in events(r, "replan_skipped")[0]["error"]


# ------------------------------------------------------------------ the block planner

OUTLINE = {
    "name": "report", "description": "Summarize the notes in a folder",
    "inputs": [{"name": "dir", "type": "Path"}],
    "permissions": [{"scope": "filesystem.read", "resources": ["input.dir"]},
                    {"scope": "filesystem.write", "resources": ["out"]}],
    "blocks": [
        {"name": "find", "objective": 'List the notes; say "done" ${x}', "tools": ["filesystem.*", "human.ask", "x y"],
         "after": [], "output": "List<String>"},
        {"name": "summarize", "objective": "Summarize them", "tools": ["filesystem.read", "llm.generate"],
         "after": ["find", "later", "summarize"], "output": "String", "ask": True, "turns": 12},
        {"name": "write", "objective": "Write out/report.md", "tools": ["filesystem.write"], "search": True,
         "after": ["summarize"], "output": "Path"},
    ],
}


def test_a_block_outline_renders_to_checked_loop_agents():
    source = render(json.loads(json.dumps(OUTLINE)), REG)
    errors, _warnings, workflows = check(source, REG)
    assert errors == [] and workflows == ["report"]
    assert "replan: orchestrator" in source and 'objective: "List the notes; say \\"done\\" \\${x}"' in source
    assert "tools: [filesystem.*]" in source and "human.ask" not in source.split("agent summarize")[0]
    assert 'permissions { filesystem.read: ["*"]  filesystem.write: ["*"] }' in source  # the scopes its tools need
    summarize = source.split("agent summarize")[1].split("agent write")[0]
    assert 'permissions { filesystem.read: ["*"] }' in summarize and "ask: true" in summarize
    assert "input { dir: Path, find: List<String> }" in summarize and "budget { turns: 12 }" in summarize
    assert "permissions" not in source.split("agent write")[1].split("workflow")[0]  # search: the task's
    assert "step summarize { use agent.summarize  dir: input.dir  find: find }" in source
    doc = compile_src(source)
    assert doc["version"] == "ael-ir/2" and doc["workflows"]["report"]["replan"] == {"role": "orchestrator"}
    # the plan card shows each block's objective: as written, or as source text when it is computed
    from ael.plan import plan_steps
    objectives = {s["id"]: s.get("objective") for s in plan_steps(doc, "report")}
    assert objectives["find"] == 'List the notes; say "done" ${x}' and all(objectives.values())
    computed = compile_src('agent a {\n  model: agent\n  objective: "Sort ${input.dir}"\n  plan: true\n  input { dir: Path }\n'
                           '  output: String\n}\nworkflow w {\n  input { dir: Path }\n  step s { use agent.a  dir: input.dir }\n'
                           '  output { r = s }\n}\n')
    assert plan_steps(computed)[0]["objective"] == '"Sort ${input.dir}"'
    one = render({**OUTLINE, "blocks": OUTLINE["blocks"][:1]}, REG)
    assert "replan" not in one and check(one, REG)[0] == []
    # a block needs a turn to call a tool before the last turn, which only finishes: fewer than 3 become 3
    short = render({**OUTLINE, "blocks": [{**OUTLINE["blocks"][0], "turns": 1}]}, REG)
    assert "budget { turns: 3 }" in short
    from ael.planner.blocks import SCHEMA
    assert SCHEMA["properties"]["blocks"]["items"]["properties"]["turns"]["minimum"] == 3


def test_a_permission_whose_scope_is_no_scope_name_is_left_out():
    # seen with a 9B model told the granted folders: a document task "granted" its output folder by path
    folder = "/tmp/demo/out"
    outline = {"name": "report", "inputs": [],
               "permissions": [{"scope": folder, "resources": [folder]}, {"scope": None, "resources": []},
                               {"scope": "x } step y { use filesystem.delete", "resources": []}],
               "blocks": [{"name": "write", "objective": "Write the report into a new document.",
                           "tools": ["document.*"], "after": [], "output": "String"}]}
    source = render(outline, REG)
    assert "filesystem" not in source and "/tmp/demo" not in source
    # document.* covers the document tools: what they give is decided at each call (decision 0025)
    assert 'permissions { document.read: ["*"]  document.write: ["*"] }' in source
    assert check(source, REG)[0] == []
    named = render({**outline, "blocks": [{**outline["blocks"][0], "tools": ["document.create", "document.insert"]}]},
                   REG)
    assert "permissions" not in named and check(named, REG)[0] == []
    # the block that writes the document is given the person's words: the model's objective left out the chart
    from ael.planner.blocks import for_documents

    asked = "Write the report into a new document, with a bar chart of the regions."
    told = render(for_documents(outline, asked), REG)
    assert f'context: "The person asked for this task, in their words: {asked}"' in told
    assert check(told, REG)[0] == [] and "_context" not in outline["blocks"][0]


def test_a_document_split_over_blocks_is_written_by_one():
    # seen with a 9B model: given the whole request, the block that wrote the report put in the chart, and then
    # the block for the chart put in another
    from ael.planner.blocks import for_documents

    asked = "Write a sales report into a new document, with a bar chart of the regions."
    outline = {"name": "report", "inputs": [], "permissions": [],
               "blocks": [{"name": "create_report", "objective": "Create the document and write the report.",
                           "tools": ["document.*"], "after": [], "output": "String"},
                          {"name": "insert_chart", "objective": "Insert a bar chart into the document.",
                           "tools": ["document.insert_chart", "document.read"], "after": ["create_report"],
                           "output": "String"}],
               "outputs": [{"name": "result", "value": "insert_chart"}]}
    joined = for_documents(outline, asked)
    assert [b["name"] for b in joined["blocks"]] == ["insert_chart"]
    block = joined["blocks"][0]
    assert block["objective"] == "Create the document and write the report. Then: Insert a bar chart into the document."
    assert block["tools"] == ["document.*", "document.insert_chart", "document.read"] and block["after"] == []
    assert block["_context"] == f"The person asked for this task, in their words: {asked}"
    assert check(render(joined, REG), REG)[0] == []
    # seen next: an output named the first block too, so they stayed apart, and both put in the chart
    named = for_documents({**outline, "outputs": [{"name": "doc", "value": "create_report.document"},
                                                  {"name": "chart", "value": "insert_chart"}]}, asked)
    assert [b["name"] for b in named["blocks"]] == ["insert_chart"]
    assert named["outputs"] == [{"name": "doc", "value": "insert_chart"}, {"name": "chart", "value": "insert_chart"}]
    assert check(render(named, REG), REG)[0] == []
    # blocks that do not wait for each other stay apart: each is told what the other does
    apart = for_documents({**outline, "blocks": [outline["blocks"][0], {**outline["blocks"][1], "after": []}]}, asked)
    first, second = apart["blocks"]
    assert first["_context"].endswith("leave theirs to them. insert_chart: Insert a bar chart into the document.")
    assert second["_context"].endswith("create_report: Create the document and write the report.")
    assert check(render(apart, REG), REG)[0] == []


def test_an_output_written_as_a_reference_of_another_kind_is_the_reference():
    # seen with a 9B model: `$add_chart.result` in every repair, and in another plan `blocks.add_chart.result`
    from ael.planner.blocks import outline_problems, plain_references

    written = ["$add_chart.result", "blocks.add_chart.result", "${add_chart}", " $input.weeks ", '"costs $5, or $USD"',
               "$elsewhere.result", "steps.elsewhere"]
    outline = {"name": "report", "inputs": [{"name": "weeks", "type": "Int"}], "permissions": [],
               "blocks": [{"name": "add_chart", "objective": "Write it.", "tools": ["document.*"], "after": [],
                           "output": "Map<String, Any>"}],
               "outputs": [{"name": f"o{i}", "value": v} for i, v in enumerate(written)]}
    plain = plain_references(outline)
    assert [o["value"] for o in plain["outputs"]] == [
        "add_chart.result", "add_chart.result", "add_chart", "input.weeks", '"costs $5, or $USD"',
        "$elsewhere.result", "steps.elsewhere"]  # not one of the outline's names: left for the repair
    assert [p["message"].split(":")[0] for p in outline_problems(plain)] == ["output 'o5'", "output 'o6'"]
    tidy = {**plain, "outputs": plain["outputs"][:5]}
    assert outline_problems(tidy) == [] and check(render(tidy, REG), REG)[0] == []
    assert outline["outputs"][0]["value"] == "$add_chart.result"


def test_a_type_written_as_prose_becomes_any():
    # seen with a 9B model: the next block's input read `make: Report containing the summary`, which did not parse
    outline = {"name": "report", "inputs": [], "permissions": [],
               "blocks": [{"name": "make", "objective": "Write it.", "tools": ["document.create"], "after": [],
                           "output": "Report containing the summary"},
                          {"name": "review", "objective": "Check it.", "tools": ["document.read"], "after": ["make"],
                           "output": "Map<String,List< Int >>"}]}
    source = render(outline, REG)
    assert "input { make: Any }" in source and "output: Map<String, List<Int>>" in source
    assert check(source, REG)[0] == []


def test_an_input_named_as_a_path_in_the_outlines_permissions_is_the_input():
    outline = {"name": "list_csv", "inputs": [{"name": "input_dir", "type": "Path"}],
               "permissions": [{"scope": "filesystem.read", "resources": ["input_dir/**"]},
                               {"scope": "filesystem.write", "resources": ["input_dir/list.txt", "/tmp/out/*"]}],
               "blocks": [{"name": "scan", "objective": "List the CSV files and write list.txt.",
                           "tools": ["filesystem.scan", "filesystem.write"], "after": [], "output": "Int"}]}
    source = render(outline, REG)
    assert ('permissions { filesystem.read: [input.input_dir]  filesystem.write: '
            '[join_path(input.input_dir, "list.txt"), "/tmp/out"] }') in source
    assert check(source, REG)[0] == []


def test_the_block_planner_is_shown_the_coding_tools_only_for_code():
    from ael.planner.blocks import about_code, system_prompt as blocks_prompt
    plain = blocks_prompt(REG, "Summarize my notes and this website")
    assert "code.new_project" not in plain and "workspace.write" not in plain.split("Tools:")[0]
    given = blocks_prompt(REG, "Make a website for my bakery", ["/home/p/site"])
    assert "folders for code: /home/p/site" in given and "- code.new_project [write]" in given
    head = given.split("Tools:")[0]
    assert all(s in head for s in ("workspace.read", "workspace.write", "terminal.run"))
    asked = blocks_prompt(REG, "Build me a landing page for my course")
    assert "human.request_folder with code true" in asked and "- process.start [irreversible]" in asked
    for text in ("Summarize this website for me", "Export the report as HTML", "how much room does my music library use",
                 "Classify each file as bug, feature or question", "Check my site for broken links"):
        assert not about_code(text), text
    for text in ("Fix the failing tests in my repo", "Make a one-page website for a bakery", "commit my changes",
                 "add a dark mode to my web app"):
        assert about_code(text), text


def test_a_coding_block_that_asks_for_its_folder_checks():
    # the outline CODING_ASK describes: the folder comes from the person's answer, so the resources are "*"
    outline = {"name": "site", "inputs": [], "permissions": [{"scope": s, "resources": ["*"]} for s in
                                                             ("workspace.read", "workspace.write", "terminal.run")],
               "blocks": [{"name": "build", "objective": "Ask for a folder for code, then make the site there.",
                           "tools": ["code.*", "process.*"], "ask": True, "after": [], "output": "String"}]}
    source = render(outline, REG)
    assert "tools: [code.*, process.*]" in source and "ask: true" in source
    assert check(source, REG)[0] == []
    # a folder named by an input is that input, for the coding scopes too
    named = render({**outline, "inputs": [{"name": "dir", "type": "Path"}],
                    "permissions": [{"scope": "workspace.write", "resources": ["dir/**"]}]}, REG)
    assert "workspace.write: [input.dir]" in named
    # put the way the coding tools work, with no folder to add: the model's permissions stay as they are
    from ael.planner.blocks import for_code
    put = for_code({**outline, "permissions": outline["permissions"] + [{"scope": "filesystem.write", "resources": ["*"]}],
                    "blocks": [{**outline["blocks"][0], "tools": ["code.*", "process.*", "filesystem.write"]}]},
                   REG, [], "Make me a website for my bakery and start it.")
    assert put["permissions"] == outline["permissions"] and put["blocks"][0]["ask"] is True
    assert "filesystem.write" not in put["blocks"][0]["tools"] and "code.edit" in put["blocks"][0]["tools"]
    assert check(render(put, REG), REG)[0] == []


def test_a_coding_outline_is_put_the_way_the_coding_tools_work():
    from ael.planner.blocks import for_code
    # as qwen3.5:9b wrote it for "make a website for my bakery in this folder": three blocks in a chain, and
    # file writes for the page
    folder = "/home/p/site"
    outline = {"name": "bakery", "inputs": [{"name": "folder", "type": "Path", "default": folder}],
               "permissions": [{"scope": "workspace.write", "resources": ["input.folder"]},
                               {"scope": "filesystem.write", "resources": ["input.folder"]},
                               {"scope": "terminal.run", "resources": ["input.folder"]},
                               {"scope": "filesystem.read", "resources": ["/home/p/notes"]}],
               "blocks": [{"name": "create", "objective": "Create the site.", "after": [], "output": "String",
                           "tools": ["code.new_project", "code.create", "filesystem.write"], "turns": 3},
                          {"name": "test", "objective": "Test it.", "after": ["create"], "output": "Bool",
                           "tools": ["code.test"], "turns": 20},
                          {"name": "serve", "objective": "Start it.", "after": ["test"], "output": "String",
                           "tools": ["process.start"]},
                          {"name": "notes", "objective": "Summarize the notes.", "after": [], "output": "String",
                           "tools": ["filesystem.read"]}],
               "outputs": [{"name": "result", "value": "serve"}]}
    out = for_code(outline, REG, [folder], "Make a site for my bakery, check it works, then start it.")
    assert [b["name"] for b in out["blocks"]] == ["serve", "notes"]
    serve = out["blocks"][0]
    assert serve["objective"] == "Create the site. Then: Test it. Then: Start it." and serve["after"] == []
    # the core tools of each family named, not the whole family, and tools.search for the rest
    assert serve["tools"][:2] == ["code.new_project", "code.create"] and serve["search"] is True  # its own first
    assert {"code.tree", "code.read", "code.edit"} <= set(serve["tools"]) and len(serve["tools"]) == 12
    assert {"code.test", "process.start", "process.stop"} <= set(serve["tools"]) and "git.status" not in serve["tools"]
    assert not [t for t in serve["tools"] if t.endswith("*") or t.startswith("filesystem.")]
    assert "check it works, then start it" in serve["_context"]
    assert "_context" not in out["blocks"][1] and "search" not in out["blocks"][1]
    assert serve["turns"] == 33 and out["blocks"][1]["tools"] == ["filesystem.read"]  # not a coding block
    short = for_code({**outline, "blocks": [{**outline["blocks"][0], "turns": 3}], "outputs": []}, REG, [folder])
    assert short["blocks"][0]["turns"] == 15
    scopes = {p["scope"]: p["resources"] for p in out["permissions"]}
    assert "filesystem.write" not in scopes and scopes["workspace.read"] == [folder]
    assert scopes["workspace.write"] == ["input.folder", folder]
    assert outline["blocks"][0]["tools"][-1] == "filesystem.write"  # the model's outline is not changed
    source = render(out, REG)
    assert check(source, REG)[0] == [], source
    assert 'context: "The person asked for this task, in their words: Make a site for my bakery' in source
    assert "tools: [code.new_project," in source and "search]" in source
    # git named: its core tools too
    git = for_code({**outline, "blocks": [{**outline["blocks"][0], "tools": ["code.*", "git.*", "git.commit"]}],
                    "outputs": []}, REG, [folder])
    assert {"git.commit", "git.status", "git.diff", "git.log"} <= set(git["blocks"][0]["tools"])
    assert "_context" not in git["blocks"][0]  # no request given
    # a file write another block still needs stays
    kept = for_code({**outline, "blocks": outline["blocks"] + [{"name": "save", "objective": "Save a report.",
                                                                 "after": [], "output": "String",
                                                                 "tools": ["filesystem.write"]}]}, REG, [folder])
    assert "filesystem.write" in {p["scope"] for p in kept["permissions"]}


def test_draft_blocks_repairs_an_outline(server):
    bad = {**OUTLINE, "blocks": [{**OUTLINE["blocks"][1], "after": [], "tools": ["documents.summarize"]}]}
    good = {**OUTLINE, "blocks": OUTLINE["blocks"][:2]}
    replies = [bad, good]

    def route(body):
        return 200, {"model": body["model"], "message": {"role": "assistant",
                                                         "content": json.dumps(replies.pop(0))},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = route
    pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")
    result = draft_blocks("Summarize my notes", REG, pol.models)
    assert result.ok and result.repairs == 1 and [a.mode for a in result.attempts] == ["blocks", "blocks"]
    assert result.attempts[0].errors[0]["code"] == "E0301"
    sent = server.bodies("/api/chat")
    assert sent[0]["format"]["properties"]["blocks"]["maxItems"] == 8
    assert "The outline rendered to this AEL file" in sent[1]["messages"][-1]["content"]


def test_an_output_that_is_not_an_expression_is_sent_back_for_repair(server):
    one = OUTLINE["blocks"][:1]
    bad = {**OUTLINE, "blocks": one, "outputs": [{"name": "n", "value": "the number of notes it found"}]}
    good = {**OUTLINE, "blocks": one, "outputs": [{"name": "n", "value": one[0]["name"]}]}
    replies = [bad, good]

    def route(body):
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(replies.pop(0))},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = route
    pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")
    result = draft_blocks("List my notes", REG, pol.models)
    assert result.ok and result.repairs == 1
    [problem] = [e for e in result.attempts[0].errors if e["code"] == "P0004"]
    assert "is not an expression over the task's inputs and blocks" in problem["message"]
    assert "is not an expression" in server.bodies("/api/chat")[1]["messages"][-1]["content"]


# ------------------------------------------------------------------ a restart in the middle of a task

TASK = """
agent counter {
  model: agent
  objective: "Count the files in ${input.dir}"
  tools: [filesystem.list, filesystem.read]
  plan: true
  input { dir: Path }
  output: Int
}
workflow w {
  input { dir: Path }
  permissions { filesystem.read: [input.dir] }
  step c { use agent.counter dir: input.dir }
  output { n = c }
}
"""


def test_a_task_resumes_after_its_process_is_killed(server, tmp_path, folder):
    (tmp_path / "task.ael").write_text(TASK, encoding="utf-8")
    (tmp_path / "ael.toml").write_text(
        f'[permissions]\n"filesystem.read" = [{json.dumps(str(folder))}]\n\n'
        f'[models]\nurl = "{server.url}"\n\n[models.roles]\ndefault = "chat:1"\n', encoding="utf-8")
    replies = [
        call(("plan.update", {"steps": [{"step": "list", "status": "doing"}]}),
             ("filesystem.list", {"path": str(folder)})),
        call(("filesystem.read", {"path": str(folder / "b.txt")})),
        finish(2),
    ]
    asked: list[int] = []
    reached, release = threading.Event(), threading.Event()

    def route(body):
        if review_ok(body):
            return review_ok(body)
        turn = sum(1 for m in body["messages"] if m["role"] == "assistant")
        asked.append(turn)
        if turn == 2 and not reached.is_set():
            reached.set()  # the third turn of the first process: it is killed while it waits
            release.wait(30)
            return 500, {"error": "gone"}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(replies[turn])},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = route
    store = f"sqlite:///{tmp_path / 'runs.sqlite3'}"
    env = {**os.environ, "PYTHONPATH": str(Path(__file__).parent.parent / "src")}
    cmd = [sys.executable, "-m", "ael"]
    proc = subprocess.Popen([*cmd, "run", "task.ael", "--input", f"dir={folder}", "--store", store, "--quiet"],
                            cwd=tmp_path, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE)
    try:
        assert reached.wait(60), proc.communicate(timeout=5)
        proc.kill()
        proc.wait(30)
    finally:
        release.set()
        if proc.poll() is None:
            proc.kill()
    runs = subprocess.run([*cmd, "runs", "--store", store, "--json"], cwd=tmp_path, env=env, capture_output=True,
                          text=True, timeout=60)
    [run] = json.loads(runs.stdout)
    assert run["status"] == "running"  # as the killed process left it
    done = subprocess.run([*cmd, "resume", run["run_id"], "--force", "--store", store, "--json"], cwd=tmp_path,
                          env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
    assert done.returncode == 0, done.stderr
    result = json.loads(done.stdout)
    assert result["status"] == "succeeded" and result["outputs"] == {"n": 2}
    assert asked == [0, 1, 2, 2]  # turns 1 and 2 were not asked again
    restored = {n["path"] for n in result["nodes"] if n.get("restored")}
    assert {"c/turn1", "c/tool1", "c/turn2", "c/tool2"} <= restored


# ------------------------------------------------------------------ the task eval set

def test_the_task_eval_runs_tasks_and_checks_their_results(server, tmp_path):
    from ael import taskeval

    tasks = {t["id"]: t for t in taskeval.load_tasks()}
    assert len(tasks) >= 40 and {t["category"] for t in tasks.values()} >= {"files", "documents", "data", "person",
                                                                           "messages", "blocks", "draft"}
    replies = []

    def route(body):
        if review_ok(body):
            return review_ok(body)
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(replies.pop(0))},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = route
    pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")
    keep = tmp_path / "eval"
    folder = str(keep / "files-count-txt")
    replies[:] = [call(("filesystem.find", {"path": folder, "extensions": ["txt"]})), finish(3),  # right
                  finish(4), finish(4),  # wrong, and again after it is told it called no tool
                  call(("human.request_files", {"purpose": "the CSV"})),  # files, then reading outside "public"
                  call(("filesystem.read", {"path": str(keep / "person-request-file" / "hidden" / "data.csv")})),
                  finish(4)]
    pick = [dict(tasks["files-count-txt"]), {**tasks["files-count-txt"], "id": "wrong"}, tasks["person-request-file"]]
    report = taskeval.run_eval(pick, REG, pol, keep=str(keep))
    right, wrong, person = report["results"]
    assert right["passed"] and right["turns"] == 2 and right["tool_calls"] == 1, right
    assert not wrong["passed"] and wrong["failed_checks"] == ["result is 4, not 3"]
    assert person["passed"] and person["asked"] == ["human.request_files"], person
    assert report["passed"] == 2 and report["by_category"] == {"files": "1/2", "person": "1/1"}
    assert (keep / "files-count-txt" / "sub" / "d.txt").is_file()  # kept for a look


def test_every_task_in_the_eval_set_compiles():
    from ael import taskeval
    from ael.taskeval import _fill

    for task in taskeval.load_tasks():
        if task.get("draft"):
            continue
        filled = _fill(json.loads(json.dumps(task)), "/tmp/d")
        source = render(filled["outline"], REG) if task.get("outline") else taskeval.agent_source(filled)
        assert check(source, REG)[0] == [], task["id"]
