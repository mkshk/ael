"""M12 through `ael serve`: questions for the person, messages to a task, pausing, and drafting blocks."""
from __future__ import annotations

import http.client
import json
import time

import pytest

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from fake_server import FakeServer  # noqa: E402
from test_serve import serve, start_run  # noqa: E402,F401  (serve is a fixture)

ASK = """\
workflow w {
  step q { use human.ask question: "Which month?" }
  step c { use human.choose question: "Format?" options: ["md", "pdf"] }
  output { month = q  format = c }
}
"""


def waiting(client, run_id):
    return client.wait_status(run_id, "waiting", "succeeded", "failed")


def test_questions_are_listed_answered_and_the_run_resumes(serve):
    client = serve()
    run_id = start_run(client, {"source": ASK})
    data = waiting(client, run_id)
    assert data["run"]["status"] == "waiting"
    pending = {q["path"]: q for q in data["questions"]}
    assert set(pending) == {"q", "c"} and pending["c"]["request"]["options"] == ["md", "pdf"]
    listed = client.get("/v1/questions")[2]["questions"]
    assert {q["path"] for q in listed if q["run_id"] == run_id} == {"q", "c"}
    assert client.get("/v1/questions", token="editor")[0] == 403
    runs = client.get("/v1/runs")[2]["runs"]
    assert next(r for r in runs if r["run_id"] == run_id)["pending_questions"] == 2

    url = f"/v1/runs/{run_id}/questions/c"
    good = {"answer": "pdf", "args_hash": pending["c"]["args_hash"], "resume": False}
    assert client.post(url, good)[2]["error"]["code"] == "presence_required"
    assert client.post(url, {**good, "args_hash": "0" * 64}, presence=True)[2]["error"]["code"] == "args_changed"
    status, _, bad = client.post(url, {**good, "answer": "docx"}, presence=True)
    assert status == 422 and bad["error"]["code"] == "bad_answer" and "md, pdf" in bad["error"]["message"]
    assert client.post(url, {"args_hash": good["args_hash"]}, presence=True)[0] == 400  # no answer, no decline
    assert client.post(f"/v1/runs/{run_id}/questions/zz", good, presence=True)[0] == 404
    status, _, done = client.post(url, good, presence=True)
    assert status == 200 and done == {"run_id": run_id, "node": "c", "status": "answered", "resumed": False}
    assert client.post(url, good, presence=True)[2]["error"]["code"] == "already_answered"

    q = {"answer": "March", "args_hash": pending["q"]["args_hash"]}
    status, _, done = client.post(f"/v1/runs/{run_id}/questions/q", q, presence=True)
    assert status == 200 and done["resumed"] is True
    data = client.wait_status(run_id, "succeeded", "failed")
    assert data["run"]["status"] == "succeeded" and data["run"]["outputs"] == {"month": "March", "format": "pdf"}
    answered = {q["path"]: q for q in data["questions"]}
    assert answered["q"]["status"] == "answered" and answered["q"]["answered_by"] == "app-user"


def test_a_declined_question_fails_the_run(serve):
    client = serve()
    run_id = start_run(client, {"source": ASK.replace('  step c { use human.choose question: "Format?" '
                                                      'options: ["md", "pdf"] }\n', "").replace("  format = c", "")})
    [q] = waiting(client, run_id)["questions"]
    status, _, done = client.post(f"/v1/runs/{run_id}/questions/q",
                                  {"decline": True, "note": "ask me later", "args_hash": q["args_hash"]}, presence=True)
    assert status == 200 and done["status"] == "declined"
    data = client.wait_status(run_id, "failed", "succeeded")
    assert data["run"]["error"]["type"] == "Declined" and "ask me later" in data["run"]["error"]["message"]


def test_messages_go_to_unfinished_runs_only(serve):
    client = serve()
    run_id = start_run(client, {"source": ASK})
    waiting(client, run_id)
    url = f"/v1/runs/{run_id}/messages"
    assert client.post(url, {"text": "use March"})[2]["error"]["code"] == "presence_required"
    assert client.post(url, {"text": ""}, presence=True)[0] == 400
    assert client.post(url, {"text": "x" * 4001}, presence=True)[0] == 400
    status, _, data = client.post(url, {"text": "use March"}, presence=True)
    assert status == 202 and data == {"run_id": run_id, "seq": 1, "status": "queued"}
    assert [m["text"] for m in client.get(f"/v1/runs/{run_id}")[2]["messages"]] == ["use March"]
    assert client.post(f"/v1/runs/{run_id}/pause")[2]["error"]["code"] == "not_active"
    assert client.post(f"/v1/runs/{run_id}/cancel", {})[0] == 200
    client.wait_status(run_id, "cancelled")
    assert client.post(url, {"text": "late"}, presence=True)[2]["error"]["code"] == "finished"


LOOP = """\
agent helper {
  model: agent
  objective: "Say hello"
  plan: true
  output: String
}
workflow w {
  step a { use agent.helper }
  output { said = a }
}
"""


def test_a_running_task_pauses_at_its_next_turn_and_resumes(serve):
    fake = FakeServer()
    turns = []

    def route(body):
        if body["messages"][0]["content"].startswith("You check the work of an agent"):  # the finish's review
            return 200, {"model": body["model"], "message": {"role": "assistant", "content": '{"ok": true}'},
                         "done_reason": "stop", "prompt_eval_count": 1, "eval_count": 1}
        turns.append(body)
        if len(turns) == 1:
            time.sleep(0.6)  # the pause arrives during the first turn
            reply = {"say": "planning", "action": "call",
                     "calls": [{"tool": "plan.update", "args": {"steps": [{"step": "greet", "status": "doing"}]}}]}
        else:
            reply = {"say": "done", "action": "finish", "result": "hello"}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(reply)},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    fake.routes["/api/chat"] = route
    try:
        client = serve(f'[models]\nurl = "{fake.url}"\n\n[models.roles]\ndefault = "m"\n')
        run_id = start_run(client, {"source": LOOP})
        deadline = time.monotonic() + 10
        while not turns:
            assert time.monotonic() < deadline
            time.sleep(0.02)
        assert client.post(f"/v1/runs/{run_id}/pause", token="editor")[0] == 403
        status, _, data = client.post(f"/v1/runs/{run_id}/pause")
        assert status == 202 and data["status"] == "pausing"
        data = client.wait_status(run_id, "waiting", "succeeded", "failed")
        assert data["run"]["status"] == "waiting" and len(turns) == 1
        assert client.post(f"/v1/runs/{run_id}/resume", {})[0] == 202
        data = client.wait_status(run_id, "succeeded", "failed")
        assert data["run"]["outputs"] == {"said": "hello"} and len(turns) == 2
    finally:
        fake.close()


def test_draft_can_plan_blocks(serve):
    fake = FakeServer()
    outline = {"name": "hello", "inputs": [], "permissions": [],
               "blocks": [{"name": "greet", "objective": "Say hello", "tools": [], "after": [], "output": "String"}]}
    fake.routes["/api/chat"] = lambda body: (200, {"model": body["model"], "message": {
        "role": "assistant", "content": json.dumps(outline)}, "done_reason": "stop", "prompt_eval_count": 1,
        "eval_count": 1})
    try:
        client = serve(f'[models]\nurl = "{fake.url}"\n\n[models.roles]\ndefault = "m"\n')
        conn = http.client.HTTPConnection("127.0.0.1", client.port, timeout=30)
        conn.request("POST", "/v1/draft", body=json.dumps({"objective": "say hi", "blocks": True}),
                     headers={"Authorization": f"Bearer {client.tokens.editor}", "Content-Type": "application/json"})
        resp = conn.getresponse()
        frames = [f for f in resp.read().decode("utf-8").split("\n\n") if f.strip()]
        conn.close()
        result = json.loads(frames[-1].split("data: ", 1)[1])
        assert result["ok"] is True and result["workflows"] == ["hello"]
        assert result["attempts"][0]["mode"] == "blocks" and "agent greet {" in result["source"]
        assert "blocks" in fake.bodies("/api/chat")[0]["format"]["properties"]
    finally:
        fake.close()


def test_draft_is_told_the_folders_for_code_and_checks_them(serve, tmp_path):
    fake = FakeServer()
    folder = str(tmp_path / "site")
    outline = {"name": "site", "inputs": [], "permissions": [{"scope": "filesystem.write", "resources": [folder]}],
               "blocks": [{"name": "make", "objective": "Make the site", "tools": ["code.new_project", "filesystem.write"],
                           "after": [], "output": "String"}]}
    fake.routes["/api/chat"] = lambda body: (200, {"model": body["model"], "message": {
        "role": "assistant", "content": json.dumps(outline)}, "done_reason": "stop", "prompt_eval_count": 1,
        "eval_count": 1})
    try:
        client = serve(f'[models]\nurl = "{fake.url}"\n\n[models.roles]\ndefault = "m"\n')
        headers = {"Authorization": f"Bearer {client.tokens.editor}", "Content-Type": "application/json"}

        def draft(extra):
            conn = http.client.HTTPConnection("127.0.0.1", client.port, timeout=30)
            conn.request("POST", "/v1/draft", body=json.dumps({"objective": "a site for my bakery, then start it",
                                                                "blocks": True, **extra}), headers=headers)
            resp = conn.getresponse()
            status, text = resp.status, resp.read().decode("utf-8")
            conn.close()
            return status, text

        for bad in ("one folder", [""], [7], ["x" * 4097], [folder] * 11):
            status, text = draft({"code_folders": bad})
            assert status == 400 and json.loads(text)["error"]["code"] == "bad_field", bad
        assert fake.bodies("/api/chat") == []
        status, text = draft({"code_folders": [folder]})
        frames = [f for f in text.split("\n\n") if f.strip()]
        result = json.loads(frames[-1].split("data: ", 1)[1])
        assert status == 200 and result["ok"] is True, result
        system = fake.bodies("/api/chat")[0]["messages"][0]["content"]
        assert f"The person gave these folders for code: {folder}" in system
        source = result["source"]
        assert "filesystem.write" not in source
        assert f"workspace.write: [{json.dumps(folder)}]" in source  # a Windows path's backslashes are escaped
        assert 'context: "The person asked for this task, in their words: a site for my bakery, then start it"' in source
    finally:
        fake.close()
