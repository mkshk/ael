"""`/v1/modules` in `ael serve` (docs/modules.md), over real HTTP, with the fake modules of test_modules.py."""
from __future__ import annotations

import pytest

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from test_modules import LINUX_3070, env, install  # noqa: E402,F401  (env is a fixture)
from test_serve import serve  # noqa: E402,F401  (a fixture)

from ael import modules  # noqa: E402
from ael.modules import jobs  # noqa: E402


def test_the_modules_api(env, serve):
    install(env, "talk", "any", ["tiny"])
    client = serve()
    modules.configure(data_dir=str(env.data))  # build_app pointed the modules at the test profile's data folder
    modules.set_machine_report(LINUX_3070)
    status, _, view = client.get("/v1/modules")
    assert status == 200 and {m["id"] for m in view["modules"]} == {"talk", "pics", "ocr"}
    talk = next(m for m in view["modules"] if m["id"] == "talk")
    assert talk["installed"]["models"] == ["tiny"] and talk["running"] is False and talk["busy"] is False
    assert client.get("/v1/modules", token="editor")[0] == 403

    status, _, plan = client.post("/v1/modules/pics/plan", {"models": ["painter"]})
    assert status == 200 and plan["variant"] == "linux-x64-gpu"
    assert client.post("/v1/modules/nope/plan", {"models": []})[0] == 404
    assert client.post("/v1/modules/talk/plan", {"models": "tiny"})[0] == 400
    status, _, body = client.post("/v1/modules/talk/plan", {"models": ["huge"]})
    assert status == 409 and body["error"]["code"] == "licence"
    assert client.post("/v1/modules/talk/plan", {"models": ["huge"], "accept_licences": ["huge"]})[0] == 200

    assert client.post("/v1/modules/talk/release")[2] == {"id": "talk", "stopped": False}
    assert client.post("/v1/modules/nope/release")[0] == 404
    with jobs.track("talk"):
        status, _, body = client.post("/v1/modules/talk/release")
        assert status == 409 and body["error"]["code"] == "module_busy"
        assert next(m for m in client.get("/v1/modules")[2]["modules"] if m["id"] == "talk")["busy"] is True
