"""A loop agent's finish checked before it is accepted, and a second try (decision 0028)."""
import asyncio
import json

import pytest

from ael.policy import PolicyError
from ael.runtime import RunOptions, resume
from ael.runtime import checks
from ael.runtime.agent import RETRY_NO, RETRY_YES

from fake_server import FakeServer  # noqa: F401 - the fixtures below need it
from test_loop_agents import (Model, call, compile_src, events, finish, folder, go, policy, server,  # noqa: F401
                              store)

WRITER = """
agent helper {
  model: agent
  objective: "Count the files in ${input.dir} and write the number to ${input.dir}/count.txt"
  tools: [TOOLS]
  plan: true
  PROPS
  input { dir: Path }
  output: OUT
}
workflow w {
  input { dir: Path }
  permissions { filesystem.read: [input.dir]  filesystem.write: [input.dir]  filesystem.delete: [input.dir] }
  step n { use agent.helper dir: input.dir }
  output { n = n }
}
"""


def writer(tools="filesystem.list, filesystem.write", props="", out="Int"):
    return compile_src(WRITER.replace("TOOLS", tools).replace("PROPS", props).replace("OUT", out))


def write(path, text="2"):
    return call(("filesystem.write", {"path": str(path), "content": text}))


# ------------------------------------------------------------ the checks themselves

def test_the_files_an_objective_names_that_are_not_there_yet():
    text = "Read /d/in.csv and write the totals to /d/out.csv, then save /e/x.md."
    assert checks.named_paths(text) == ["/d/in.csv", "/d/out.csv", "/e/x.md"]
    there = {"/d/in.csv"}
    assert checks.expected_files(text, lambda p: p.startswith("/d/"), lambda p: p in there) == ["/d/out.csv"]
    assert checks.named_paths("the folder /d/site, version 1.2, https://a.example.com/x.html") == []


def test_a_link_on_a_host_the_tools_gave_must_be_one_they_gave():
    given = ['{"cartUrl": "https://shop.example.com/cart/7:1", "image": "https://cdn.example.com/a.jpg"}']
    written = ['<a href="https://shop.example.com/buy/7">Buy</a> <a href="https://shop.example.com">Shop</a> '
               '<img src="https://cdn.example.com/a.jpg"> <a href="https://shop.example.com/cart/7:1">ok</a> '
               '<link href="https://fonts.example.org/css">']
    assert checks.ungrounded_links(written, given) == ["https://shop.example.com/buy/7"]
    # the same link by http, with its host in capitals, with a slash or a query added: still the one given
    same = ["http://Shop.Example.com/cart/7:1/ https://shop.example.com/cart/7:1?ref=site#buy"]
    assert checks.ungrounded_links(same, given) == []
    assert checks.ungrounded_links(["https://shop.example.com/cart/7:10 https://shop.example.com/cart"], given) == [
        "https://shop.example.com/cart/7:10"]  # another variant; the cart's own page is the start of the one given


def test_a_path_in_a_result_must_be_one_an_input_or_a_tool_gave():
    types = {"SiteFolder": {"fields": {"folder": "Path", "summary": "String"}}}
    assert checks.result_paths({"folder": "/a/site", "summary": "/b"}, {"record": "SiteFolder"}, types) == ["/a/site"]
    given = ['{"path": "/t/run/site/shop", "files": ["public/index.html"]}', 'Inputs: {"dir": "/t/run"}',
             '{"folder": "C:\\\\Users\\\\me\\\\site"}']
    # one given, inside one, a folder holding one, Windows paths whatever their case, relative ones: all fine
    fine = ["/t/run/site/shop", "/t/run/site/shop/public", "/t/run/site", "c:/users/me/site/public", "public"]
    assert checks.ungrounded_paths(fine, given) == []
    # M19: a block's SiteFolder named a folder that dropped two of the real one's parts
    assert checks.ungrounded_paths(["/t/shop", "/t/run2/site"], given) == ["/t/shop", "/t/run2/site"]


def test_a_made_up_path_in_a_result_is_sent_back(server, folder):
    model = Model(server, [write(folder / "count.txt"), finish(str(folder.parent / "count.txt")),
                           finish(str(folder / "count.txt"))])
    r = go(writer(out="Path"), server, folder)
    assert r.ok and r.outputs == {"n": str(folder / "count.txt")}, r.error
    [check] = events(r, "agent_check")
    assert check["check"] == "paths" and str(folder.parent / "count.txt") in check["message"]
    assert "which no input or tool gave" in model.last(2)


def test_a_review_that_cannot_be_read_finds_nothing_missing():
    reply = lambda text, done=True: {"text": text, "finished": done}  # noqa: E731
    assert checks.review_verdict(reply('{"ok": true}')) == ""
    assert checks.review_verdict(reply('{"ok": false, "missing": "the total"}')) == "the total"
    assert checks.review_verdict(reply('{"ok": false}')) == "something the objective asks for is missing"
    assert checks.review_verdict(reply("not json")) == ""
    assert checks.review_verdict(reply('{"ok": false}', done=False)) == ""


# ------------------------------------------------------------ in the loop

def test_a_finish_before_the_named_file_is_written_is_sent_back(server, folder):
    model = Model(server, [finish(2), write(folder / "count.txt"), finish(2)])
    r = go(writer(), server, folder)
    assert r.ok, r.error
    [check] = events(r, "agent_check")
    # the check names the file as the objective spells it ("${input.dir}/count.txt", so on Windows with a \ and a /)
    assert check["check"] == "files" and f"{folder}/count.txt" in check["message"]
    assert "not written yet" in model.last(1) and (folder / "count.txt").read_text() == "2"
    assert len(model.reviewed) == 1  # only the finish that passed the other checks was reviewed


def test_a_made_up_link_on_a_store_the_tools_gave_is_sent_back(server, folder):
    (folder / "products.json").write_text(json.dumps({"cartUrl": "https://shop.example.com/cart/7:1"}))
    model = Model(server, [call(("filesystem.read", {"path": str(folder / "products.json")})),
                           finish("Buy it at https://shop.example.com/buy/7"),
                           finish("Buy it at https://shop.example.com/cart/7:1")])
    src = WRITER.replace("Count the files in ${input.dir} and write the number to ${input.dir}/count.txt",
                         "Give the link to buy the product in ${input.dir}/products.json")
    r = go(compile_src(src.replace("TOOLS", "filesystem.read").replace("PROPS", "").replace("OUT", "String")),
           server, folder)
    assert r.ok and r.outputs == {"n": "Buy it at https://shop.example.com/cart/7:1"}, r.error
    [check] = events(r, "agent_check")
    assert check["check"] == "links" and "https://shop.example.com/buy/7" in check["message"]
    assert "not among the links" in model.last(2)


def test_a_finish_that_called_none_of_its_tools_is_sent_back_once(server, folder):
    # M19: a block revised to make figures up finished on its first turn with none of its QuickBooks tools called
    (folder / "count.txt").write_text("2")
    model = Model(server, [finish(2), finish(2)])
    r = go(writer(), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [check] = events(r, "agent_check")
    assert check["check"] == "tools" and "filesystem.list, filesystem.write" in check["message"]
    assert "without having called any of your tools" in model.last(1) and len(model.reviewed) == 1
    Model(server, [finish(2)] * 2)
    r = go(writer(tools="human.ask", props="ask: true"), server, folder)  # only the person's tools: not checked
    assert r.ok and not [e for e in events(r, "agent_check") if e["check"] == "tools"]


def test_the_review_is_advice_once_a_try(server, folder):
    (folder / "count.txt").write_text("2")
    model = Model(server, [call(("filesystem.list", {"path": str(folder)})), finish(2), finish(2)],
                  reviews=[{"ok": False, "missing": "the number of folders"}])
    r = go(writer(), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    assert [e["check"] for e in events(r, "agent_check")] == ["review"]
    assert "a review of your result found: the number of folders" in model.last(2)
    assert len(model.reviewed) == 1  # the second finish was not reviewed again
    assert [e["ok"] for e in events(r, "agent_review")] == [False]
    body = model.reviewed[0]["messages"][1]["content"]
    assert body.startswith("Objective: Count the files in") and "Result: 2" in body


def test_a_review_that_fails_does_not_stop_the_task(server, folder):
    (folder / "count.txt").write_text("2")
    model = Model(server, [call(("filesystem.list", {"path": str(folder)})), finish(2)])
    route = model.route

    def failing(body):
        if body["messages"][0]["content"].startswith("You check the work of an agent"):
            return 500, {"error": "the reviewer is down"}
        return route(body)

    server.routes["/api/chat"] = failing
    r = go(writer(), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error


def test_no_review_when_the_run_says_so(server, folder):
    (folder / "count.txt").write_text("2")
    model = Model(server, [finish(2)])
    r = go(writer(), server, folder, review=False)
    assert r.ok and model.reviewed == []


def test_no_review_when_the_policy_says_so(server, folder):
    (folder / "count.txt").write_text("2")
    model = Model(server, [finish(2)])
    r = go(writer(), server, folder, policy=policy(server, folder, tasks={"review": False}))
    assert r.ok and model.reviewed == []
    assert policy(server, folder).task_review is True  # on unless the policy turns it off
    for bad in ({"review": "no"}, {"reviews": False}, []):
        with pytest.raises(PolicyError):
            policy(server, folder, tasks=bad)


def test_a_finish_refused_on_the_last_turn_gets_one_more(server, folder):
    model = Model(server, [finish(2), write(folder / "count.txt"), finish(2)])
    r = go(writer(props="budget { turns: 1, retries: 0 }"), server, folder)
    assert not r.ok and r.error["type"] == "LimitExceeded"  # one more turn to fix it, which it used to write
    model = Model(server, [finish(2), finish(2)])
    (folder / "count.txt").write_text("2")
    r = go(writer(props="budget { turns: 1, retries: 0 }"), server, folder)
    assert r.ok  # nothing was refused: one turn was enough


# ------------------------------------------------------------ a second try

def test_a_try_that_ends_without_a_result_is_tried_again_told_what_it_did(server, folder):
    model = Model(server, [call(("filesystem.list", {"path": str(folder)})),
                           call(("filesystem.list", {"path": str(folder), "recursive": True})),
                           write(folder / "count.txt"), finish(2)])
    r = go(writer(props="budget { turns: 2 }"), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [retry] = events(r, "agent_retry")
    assert retry["attempt"] == 2 and retry["asked"] is False and "did not finish within 2 turns" in retry["why"]
    assert [e["turn"] for e in events(r, "agent_turn")] == [1, 2, 3, 4]  # the second try goes on numbering
    assert [e.get("attempt") for e in events(r, "agent_turn")] == [None, None, 2, 2]
    second = model.bodies[2]["messages"][1]["content"]
    assert "This is try 2 at this step" in second and "filesystem.list" in second
    assert "Turn 1 of 2" in model.last(2)
    assert not events(r, "question_asked")


def test_a_later_try_still_has_to_write_the_file_the_first_left_empty(server, folder):
    listing = call(("filesystem.list", {"path": str(folder)}))
    Model(server, [write(folder / "count.txt", ""), listing, call(("filesystem.list", {"path": str(folder), "recursive": True})),
                   finish(2), call(("filesystem.write", {"path": str(folder / "count.txt"), "content": "2",
                                                         "overwrite": True})), finish(2)])
    r = go(writer(props="budget { turns: 3 }"), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [check] = events(r, "agent_check")
    assert check["check"] == "files" and check["turn"] == 4 and (folder / "count.txt").read_text() == "2"


def test_a_check_that_refuses_three_finishes_in_a_row_ends_the_try(server, folder):
    # M19: a block that had emptied the file it was to write finished 22 times, each refused, until its turns ran out
    # (an empty filesystem.write is refused since M20, so the file is emptied here by an append of nothing)
    empty = call(("filesystem.append", {"path": str(folder / "count.txt"), "content": ""}))
    Model(server, [empty] + [finish(2)] * 3 + [
        call(("filesystem.write", {"path": str(folder / "count.txt"), "content": "2", "overwrite": True})), finish(2)])
    r = go(writer(tools="filesystem.list, filesystem.write, filesystem.append", props="budget { turns: 20 }"),
           server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [retry] = events(r, "agent_retry")
    assert retry["why"].startswith("agent helper finished 3 times without passing its files check")
    first = [e for e in events(r, "agent_check")][0]["message"]
    assert "count.txt is empty: a write left nothing in it" in first and "with its whole content" in first
    assert [e["turn"] for e in events(r, "agent_turn")] == [1, 2, 3, 4, 5, 6]


def test_a_check_counts_again_after_a_call_that_succeeded(server, folder):
    listing = call(("filesystem.list", {"path": str(folder)}))
    Model(server, [finish(2), finish(2), listing, finish(2), finish(2), write(folder / "count.txt"), finish(2)])
    r = go(writer(props="budget { turns: 20, retries: 0 }"), server, folder)
    assert r.ok, r.error  # two refusals, a call, two more: never three in a row
    assert [e["check"] for e in events(r, "agent_check")] == ["files"] * 4


def test_a_write_with_no_content_is_refused(server, folder):
    # M20: a block that had nothing to write wrote an empty index.html over the page the block before had made
    (folder / "count.txt").write_text("2")
    blank = call(("filesystem.write", {"path": str(folder / "count.txt"), "content": " \n", "overwrite": True}))
    Model(server, [blank, call(("filesystem.list", {"path": str(folder)})), finish(2)])
    r = go(writer(), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [refused] = [e for e in events(r, "agent_turn") if e.get("problem")]
    assert refused["turn"] == 1 and refused["problem"].startswith(
        f"filesystem.write with no content would leave {folder / 'count.txt'} empty: write the whole content")
    assert (folder / "count.txt").read_text() == "2"


def test_a_write_to_a_path_with_a_folder_left_out_is_told_the_granted_one(server, folder):
    # M20's eval: a local model wrote a task's long path with one of its folders left out, was refused, and asked
    # for a permission and a folder instead, which the eval does not give
    wrong = folder.parent.parent / folder.name / "count.txt"
    Model(server, [write(wrong), write(folder / "count.txt"), finish(2)])
    r = go(writer(), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [failed] = events(r, "node_failed")
    assert failed["error"]["message"].endswith(f": did you mean {folder / 'count.txt'}? That path is granted")
    assert (folder / "count.txt").read_text() == "2" and not wrong.exists()


def test_the_granted_path_a_refused_one_may_mean():
    from ael.permissions import PermissionSet, normalize

    # grants as a run has them: normalised, so on Windows with the drive and backslashes
    granted = PermissionSet.from_values({"filesystem.write": ["/w/final/full/task-a", "/w/out/report.md"]}, "/")
    assert granted.near("filesystem.write", "/w/final/task-a/month.txt", "/") == \
        normalize("/w/final/full/task-a/month.txt", "/")
    assert granted.near("filesystem.write", "/w/report.md", "/") == normalize("/w/out/report.md", "/")
    assert granted.near("filesystem.write", "/w/elsewhere/notes.md", "/") is None
    assert granted.near("web.fetch", "https://example.com/task-a", "/") is None
    two = PermissionSet.from_values({"filesystem.write": ["/a/task-a", "/b/task-a"]}, "/")
    assert two.near("filesystem.write", "/c/task-a/month.txt", "/") is None  # which one is not clear


def test_an_empty_file_may_be_written_when_the_objective_asks_for_one(server, folder):
    src = WRITER.replace("Count the files in ${input.dir} and write the number to ${input.dir}/count.txt",
                         "Make an empty file named keep in ${input.dir}, then count the files in it")
    Model(server, [call(("filesystem.write", {"path": str(folder / "keep"), "content": ""})), finish(1)])
    r = go(compile_src(src.replace("TOOLS", "filesystem.list, filesystem.write").replace("PROPS", "")
                       .replace("OUT", "Int")), server, folder)
    assert r.ok and not [e for e in events(r, "agent_turn") if e.get("problem")], r.error
    assert (folder / "keep").read_text() == ""


def test_a_call_that_failed_twice_in_a_try_is_not_sent_again(server, folder):
    # M19: a model went round "a folder, an export as PDF (failed), a question (declined)" for 40 turns
    (folder / "count.txt").write_text("2")
    gone, listing = call(("filesystem.read", {"path": str(folder / "gone.txt")})), call(("filesystem.list", {"path": str(folder)}))
    model = Model(server, [gone, listing, gone, listing, gone, finish(2)])
    r = go(writer(tools="filesystem.list, filesystem.read, filesystem.write"), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    refused = [e for e in events(r, "agent_turn") if e.get("problem")]
    assert [e["turn"] for e in refused] == [5]
    assert refused[0]["problem"].startswith("filesystem.read with these arguments failed 2 times, and nothing has")
    assert "never ask for what a tool cannot do" in model.reviewed[0]["messages"][0]["content"]


def test_a_failed_call_may_be_sent_again_after_a_change(server, folder):
    (folder / "count.txt").write_text("2")
    path = str(folder / "later.txt")
    gone, listing = call(("filesystem.read", {"path": path})), call(("filesystem.list", {"path": str(folder)}))
    write = call(("filesystem.write", {"path": path, "content": "now here"}))
    Model(server, [gone, listing, gone, write, gone, finish(2)])
    r = go(writer(tools="filesystem.list, filesystem.read, filesystem.write"), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    assert not [e for e in events(r, "agent_turn") if e.get("problem")]
    assert [e["node"].rsplit("/", 1)[-1] for e in events(r, "node_failed") if "/tool" in e["node"]] == ["tool1", "tool3"]
    assert open(path).read() == "now here"


def test_a_conversation_too_long_for_the_role_ends_the_try_and_another_starts(server, folder):
    big = call(("filesystem.write", {"path": str(folder / "count.txt"), "content": "2" + " " * 20000}))
    Model(server, [big, finish(2), finish(2)])  # the second try is sent back once: none of its tools called yet
    pol = policy(server, folder, models={"url": server.url, "max_input_chars": 14000, "roles": {"default": "chat:1"}})
    r = go(writer(), server, folder, policy=pol)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [retry] = events(r, "agent_retry")
    assert retry["attempt"] == 2 and "the conversation reached" in retry["why"] and retry["asked"] is False


def test_a_model_call_the_server_failed_is_sent_again(server, folder):
    (folder / "count.txt").write_text("2")
    replies = [call(("filesystem.list", {"path": str(folder)})), finish(2)]
    failed = []

    def route(body):
        if body["messages"][0]["content"].startswith("You check the work of an agent"):
            return 200, {"model": body["model"], "message": {"role": "assistant", "content": '{"ok": true}'},
                         "done_reason": "stop", "prompt_eval_count": 1, "eval_count": 1}
        if not failed:
            failed.append(1)
            return 500, {"error": "CUDA error: unknown error"}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(replies.pop(0))},
                     "done_reason": "stop", "prompt_eval_count": 1, "eval_count": 1}

    server.routes["/api/chat"] = route
    r = go(writer(), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    [log] = [e for e in events(r, "capability_log") if "sent again" in e.get("message", "")]
    assert log["node"] == "n/turn1" and "CUDA error" in log["message"]


def test_no_second_try_when_its_budget_has_none(server, folder):
    Model(server, [call(("filesystem.list", {"path": str(folder)}))] * 4)
    r = go(writer(props="budget { turns: 2, retries: 0 }"), server, folder)
    assert not r.ok and r.error["type"] == "LimitExceeded" and not events(r, "agent_retry")


def deleting(server, folder):
    """The test policy, with filesystem.delete in the folder too."""
    from ael.policy import Policy

    return Policy.from_dict({"permissions": {"filesystem.read": [str(folder)], "filesystem.write": [str(folder)],
                                             "filesystem.delete": [str(folder)]},
                             "models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")


def lasting(server, folder):
    """A try that deleted a file (irreversible), then ran out of turns; the second try finishes."""
    (folder / "old.txt").write_text("old")
    return Model(server, [call(("filesystem.delete", {"path": str(folder / "old.txt")})),
                          call(("filesystem.list", {"path": str(folder)})),
                          write(folder / "count.txt"), finish(2)])


def test_after_an_act_that_cannot_be_taken_back_the_person_is_asked_first(server, folder):
    lasting(server, folder)
    asked = []

    def asker(request):
        asked.append(request)
        return {"answer": RETRY_YES}

    r = go(writer("filesystem.list, filesystem.write, filesystem.delete", "budget { turns: 2 }"), server, folder,
           asker=asker, approver=lambda request: True, policy=deleting(server, folder))
    assert r.ok, r.error
    [q] = asked
    assert q["capability"] == "human.choose" and q["node"] == "n/retry1"
    assert q["args"]["options"] == [RETRY_YES, RETRY_NO] and "filesystem.delete" in q["args"]["question"]
    assert events(r, "agent_retry")[0]["asked"] is True


def test_the_person_may_stop_the_step_instead(server, folder):
    lasting(server, folder)
    r = go(writer("filesystem.list, filesystem.write, filesystem.delete", "budget { turns: 2 }"), server, folder,
           asker=lambda request: {"answer": RETRY_NO}, approver=lambda request: True,
           policy=deleting(server, folder))
    assert not r.ok and r.error["type"] == "LimitExceeded" and not events(r, "agent_retry")
    assert not (folder / "count.txt").exists()


def test_the_question_waits_in_the_store_and_the_run_resumes_with_its_answer(server, folder, store):
    model = lasting(server, folder)
    doc = writer("filesystem.list, filesystem.write, filesystem.delete", "budget { turns: 2 }")
    opts = dict(store=store, approver=lambda request: True, policy=deleting(server, folder))
    first = go(doc, server, folder, **opts)
    assert first.status == "waiting" and first.pending_questions == ["n/retry1"], first.error
    [q] = store.questions(first.run_id)
    assert store.answer(first.run_id, "n/retry1", "answered", RETRY_YES, "tester", q["args_hash"])
    done = asyncio.run(resume(store, first.run_id, _bindings(doc), RunOptions(workdir="/", **opts)))
    assert done.ok and done.outputs == {"n": 2}, done.error
    assert len(model.bodies) == 4  # the first try's turns came from their checkpoints
    assert not (folder / "old.txt").exists() and (folder / "count.txt").read_text() == "2"


def _bindings(doc):
    from ael.runtime import Bindings

    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    return b


def test_the_eval_runs_its_set_again_and_reports_each_tasks_passes(server, tmp_path):
    from ael import taskeval
    from ael.policy import Policy
    from test_loop_agents import REG

    replies = [finish(2), finish(3)]  # round 1 wrong, round 2 right

    def route(body):
        if body["messages"][0]["content"].startswith("You check the work of an agent"):
            return 200, {"model": body["model"], "message": {"role": "assistant", "content": '{"ok": true}'},
                         "done_reason": "stop", "prompt_eval_count": 1, "eval_count": 1}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(replies.pop(0))},
                     "done_reason": "stop", "prompt_eval_count": 1, "eval_count": 1}

    server.routes["/api/chat"] = route
    pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")
    task = {"id": "three", "category": "files", "objective": "Return 3.", "output": "Int", "check": {"equals": 3}}
    report = taskeval.run_eval([task], REG, pol, keep=str(tmp_path / "e"), repeat=2)
    assert report["tasks"] == 1 and report["runs"] == 2 and report["passed"] == 1 and report["pass_rate"] == 0.5
    assert report["by_task"] == {"three": "1/2"} and report["by_category"] == {"files": "1/2"}
    assert [r["round"] for r in report["results"]] == [1, 2]
    assert (tmp_path / "e" / "round1" / "three").is_dir() and (tmp_path / "e" / "round2" / "three").is_dir()


def test_a_result_that_is_a_type_s_name_is_sent_back_once(server, folder):
    # M21: told only that its result "must be: Any", a local model finished with the word "Any" (3 of 10 tasks)
    (folder / "count.txt").write_text("2")
    model = Model(server, [write(folder / "count.txt"), finish("Any"), finish("2 files")])
    r = go(writer(out="Any"), server, folder)
    assert r.ok and r.outputs == {"n": "2 files"}, r.error
    assert 'your result is "Any", the name of a type' in model.last(2)
    assert 'not the name of a type such as "Any"' in model.bodies[0]["messages"][1]["content"]
    Model(server, [write(folder / "count.txt"), finish("Any"), finish("Any")])
    r = go(writer(out="Any"), server, folder)
    assert r.ok and r.outputs == {"n": "Any"}, r.error  # once a try: the word may be the value
    model = Model(server, [write(folder / "count.txt"), finish(2)])
    assert go(writer(), server, folder).ok
    assert '"result" must be: Int' in model.bodies[0]["messages"][1]["content"]


def test_a_reply_cut_off_again_is_told_what_a_result_needs(server, folder):
    # M21: a block wrote all the invoices a tool gave into its result, and was cut off 27 times in a row
    (folder / "count.txt").write_text("2")
    model = Model(server, [write(folder / "count.txt")] + [finish(2)] * 4)
    route, cut = model.route, [2, 3]

    def cutting(body):
        status, reply = route(body)
        if model.calls in cut:
            reply["done_reason"] = "length"
        return status, reply

    server.routes["/api/chat"] = cutting
    r = go(writer(), server, folder)
    assert r.ok and r.outputs == {"n": 2}, r.error
    assert "cut off at 2048 tokens; reply more briefly" in model.last(2)
    assert "again, 2 times in a row" in model.last(3) and "not all that the tools returned" in model.last(3)


# M22 (decision 0031): a block told to work its figures out with data.calculate

ADDER = """
agent adder {
  model: agent
  objective: "Add up the amounts in ${input.dir}/sales.csv. ADD_UP"
  tools: [filesystem.read, data.calculate]
  plan: true
  input { dir: Path }
  output: Float
}
workflow w {
  input { dir: Path }
  permissions { filesystem.read: [input.dir] }
  step n { use agent.adder dir: input.dir }
  output { n = n }
}
"""


def adder():
    from ael.planner.blocks import ADD_UP

    return compile_src(ADDER.replace(" ADD_UP", ADD_UP.replace('"', '\\"')))


def test_a_figure_the_block_worked_out_itself_is_sent_back_once(server, folder):
    # M21: three of the sales task's six runs added up wrong; told to use data.calculate, a block may still not
    (folder / "sales.csv").write_text("product,amount\nBlue mug,112.00\nOak board,64.50\n")
    read = call(("filesystem.read", {"path": str(folder / "sales.csv")}))
    model = Model(server, [read, finish(177.5), finish(177.5)])
    r = go(adder(), server, folder)
    assert r.ok and r.outputs == {"n": 177.5}, r.error
    [check] = [e for e in events(r, "agent_check") if e["check"] == "figures"]
    assert "177.5, which no tool gave: work each figure out with data.calculate" in check["message"]
    assert "finish again with this result" in model.last(2)
    # worked out by the tool: accepted at once; a figure read as it is: accepted at once
    Model(server, [read, call(("data.calculate", {"expression": "112.00 + 64.50"})), finish(176.5)])
    r = go(adder(), server, folder)
    assert r.ok and r.outputs == {"n": 176.5} and not [e for e in events(r, "agent_check") if e["check"] == "figures"]
    Model(server, [read, finish(112.0)])
    r = go(adder(), server, folder)
    assert r.ok and not [e for e in events(r, "agent_check") if e["check"] == "figures"]


def test_the_figures_a_block_worked_out_itself():
    assert checks.unworked_figures(["Total: 136.0 miles, a claim of £61.20", "1. Brightwater 7.5"],
                                   ["date,miles\n2026-12-01,12.4\n7.5"]) == ["136.0", "61.20"]
    assert checks.unworked_figures(['{"total": "23,600", "again": 23600, "deals": 3}'], [""]) == ["23,600"]
    assert checks.unworked_figures(["2026-12-12, at 10:30, order 3AB12345, v1.2.3"], ["2026-12-12"]) == []
