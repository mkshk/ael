"""AEL's browser in the engine (ael.browsing, capabilities/impl/browser.py, decision 0024): the run's sites, what asks
and what is refused, the navigation rules, human.handoff and the plan's sites, with a fake desktop app on the job
stream. The app's own side is tested in app/tests/unit/browsing."""
from __future__ import annotations

import asyncio
import json
import threading
import time

import pytest

from ael import browsing as bw, person, web
from ael.capabilities import Registry
from ael.checker import check_source
from ael.ir import lower
from ael.permissions import PermissionSet
from ael.person import AnswerError
from ael.plan import plan_sites
from ael.planner import blocks
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime, resume
from ael.store import SQLiteStore

from test_serve import serve  # noqa: F401  (a fixture: `ael serve` on a free port)

REG = Registry.default()
SITE = "localhost:8000"
HOME = f"http://{SITE}/"


def facts(name, role="button", **kw):
    base = {"ref": None, "tag": "button" if role == "button" else "input", "role": role, "name": name,
            "input_type": None, "autocomplete": None, "field_name": None, "href": None, "editable": False,
            "disabled": False, "checked": None, "submits": False, "form": None, "multiline": False,
            "file_input": False, "multiple": False, "frame_url": HOME, "fingerprint": f"fp-{name}"}
    return {**base, **kw}


POST = {"method": "post", "action": f"{HOME}account"}
GET = {"method": "get", "action": f"{HOME}search"}


def page():
    return {
        "e1": facts("Email", role="textbox", tag="input", input_type="email", editable=True, form=POST),
        "e2": facts("Password", role="textbox", tag="input", input_type="password", editable=True, form=POST),
        "e3": facts("Save changes", submits=True, form=POST),
        "e4": facts("Search", role="searchbox", tag="input", input_type="search", editable=True, form=GET),
        "e5": facts("Delete account", role="link", tag="a", href=f"{HOME}delete"),
        "e6": facts("Next page", role="link", tag="a", href=f"{HOME}?page=2"),
        "e7": facts("Card number", role="textbox", tag="input", input_type="text", editable=True,
                    autocomplete="cc-number", form=POST),
    }


class FakeApp:
    """Plays the desktop app's browser: one tab on HOME, the elements of page(), and what each job asks."""

    def __init__(self, hub):
        self.hub, self.jobs, self.acts, self.ended, self.handoffs = hub, [], [], [], []
        self.url = "about:blank"
        self.elements = page()
        self.error: str | None = None
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        before = hub.queue
        self.task = asyncio.run_coroutine_threadsafe(self.follow(), self.loop)
        deadline = time.monotonic() + 5
        while hub.queue is None or hub.queue is before:
            assert time.monotonic() < deadline, "the fake app did not connect"
            time.sleep(0.01)

    async def follow(self):
        async for chunk in self.hub.follow():
            if chunk.startswith("event: job"):
                job = json.loads(chunk.split("data: ", 1)[1])
                self.jobs.append(job)
                answer = await asyncio.to_thread(self.answer, job)
                if answer is not None:
                    self.hub.complete(job["id"], answer)

    def page(self, **kw):
        return {"tab": "t1", "url": self.url, "title": "Shop", "dialogs": [], **kw}

    def answer(self, job):
        op = job["op"]
        if op == "end":
            self.ended.append(job["run_id"])
            return None
        if op == "handoff":
            self.handoffs.append(job)
            return None
        if self.error:
            return {"error": {"code": self.error, "message": f"the app says {self.error}"}}
        if op == "navigate":
            self.url = job["url"]
            return self.page(status=200)
        if op == "inspect":
            element = self.elements.get(job["ref"]) if job["ref"] else None
            return self.page(element=element and {**element, "ref": job["ref"]})
        if op == "snapshot":
            text = "\n".join(f"[{ref}] {e['role']} {e['name']!r}" for ref, e in self.elements.items())
            return self.page(text=text, elements=len(self.elements), truncated=False, note=None)
        if op == "read":
            return self.page(text="Welcome to the shop", truncated=False)
        if op == "act":
            self.acts.append(job)
            return self.page(navigated=False, note=None)
        if op == "tabs":
            return {"tabs": [{"tab": "t1", "url": self.url, "title": "Shop", "active": True}]}
        if op == "close":
            return {"closed": True}
        return {"error": {"code": "unsupported", "message": f"no {op} here"}}

    def stop(self):
        self.loop.call_soon_threadsafe(self.task.cancel)
        deadline = time.monotonic() + 5
        while self.hub.attached:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        self.loop.call_soon_threadsafe(self.loop.stop)


class NoRobots:
    """robots.txt as a site with none would have it: everything allowed (the real check fetches it)."""

    def __init__(self):
        self.checked = []

    def check(self, url, config, pace):
        self.checked.append(url)
        return 0.0


@pytest.fixture
def robots(monkeypatch):
    fake = NoRobots()
    monkeypatch.setattr(web, "ROBOTS", fake)
    monkeypatch.setattr(web.PACER, "wait", lambda url, seconds: None)
    return fake


@pytest.fixture
def app(robots):
    hub = bw.AppBrowsing(expected=True)
    bw.install(hub)
    fake = FakeApp(hub)
    yield fake
    fake.stop()
    bw.install(None, hub)


@pytest.fixture
def store(tmp_path):
    s = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    yield s
    s.close()


def compile_src(body, sites=(SITE,)):
    grant = ", ".join(f'"{s}"' for s in sites)
    src = f"workflow w {{ permissions {{ web.act: [{grant}] }} {body} }}"
    result = check_source(src, REG)
    assert result.ok, [(d.code, d.message) for d in result.diagnostics.errors]
    return lower(result, src)


def policy(browser=None) -> Policy:
    data = {"permissions": {}}
    if browser:
        data["browser"] = browser
    return Policy.from_dict(data, base="/")


def started(sites=(SITE,)) -> PermissionSet:
    """What Start on the plan card grants (ael.person.start_grants)."""
    normalised, _ = person.start_grants({"sites": list(sites)}, "/")
    return person.start_grant_set(normalised)


def run(doc, store=None, pol=None, run_id=None, grants=None):
    opts = RunOptions(store=store, policy=pol or policy(), workdir="/", grants=grants)
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    if run_id is None:
        return Runtime(doc, bindings, opts).run_sync("w", {})
    return asyncio.run(resume(store, run_id, bindings, opts))


OPEN = f'step o {{ use browser.open url: "{HOME}" }}\n'


# ---------------------------------------------------------------- the run's sites

def test_reading_and_ordinary_steps_on_the_run_s_sites_run_without_asking(app, store):
    doc = compile_src(OPEN + '''
step s { use browser.snapshot }
step t { use browser.type ref: "e1" text: "me@example.com" }
step n { use browser.click ref: "e6" }
step q { use browser.type ref: "e4" text: "shoes" submit: true }
output { text = s.text }
''')
    r = run(doc, store, grants=started())
    assert r.ok, r.error
    assert "[e3] button 'Save changes'" in r.outputs["text"]
    assert [a["action"] for a in app.acts] == ["type", "click", "type"]
    typed = app.acts[0]
    assert typed["ref"] == "e1" and typed["text"] == "me@example.com" and typed["expect"] == "fp-Email"
    assert app.acts[2]["submit"] is True  # a search (a GET form) is navigation: no ask
    rules = app.jobs[0]["rules"]
    assert rules["cookie_hosts"] == [{"host": "localhost", "subdomains": False}]
    assert rules["private_hosts"] == [SITE] and "linkedin.com" in rules["denied_hosts"]
    assert app.ended == []  # the window closes when the run ends in `ael serve` (ael.serve.runs)


def test_without_the_sites_granted_nothing_opens(app, store):
    doc = compile_src(OPEN)
    r = run(doc, store)  # the policy grants no web.act and nobody pressed Start with the sites
    assert r.status == "failed" and r.error["type"] == "PermissionDenied"
    assert app.jobs == []


def test_a_site_that_is_not_the_run_s_is_refused_before_the_app_sees_it(app, store):
    doc = compile_src('step o { use browser.open url: "http://localhost:9000/" }', sites=(SITE, "localhost:9000"))
    r = run(doc, store, grants=started())  # Start granted only localhost:8000
    assert r.status == "failed" and r.error["type"] == "PermissionDenied"
    assert app.jobs == []


@pytest.mark.parametrize("url", ["https://www.linkedin.com/feed", "https://lnkd.in/x"])
def test_linkedin_is_never_opened(app, store, url):
    with pytest.raises(AnswerError):
        person.start_grants({"sites": ["*.linkedin.com"]}, "/")
    rules = bw.Rules("r1", "g" * 24)
    rules.update(lambda u: True, ["*"], web.WebConfig())
    assert "LinkedIn" in rules.reason(url)


def test_a_private_address_is_allowed_only_where_a_site_names_it(robots):
    rules = bw.Rules("r1", "g" * 24)
    granted = PermissionSet({bw.SCOPE: [SITE, "*.example.com"]})
    rules.update(lambda u: granted.allows(bw.SCOPE, u, "/"), [SITE, "*.example.com"], web.WebConfig())
    assert rules.reason(HOME) is None
    assert "not one of the sites" in rules.reason("http://localhost:9000/")
    assert "not one of the sites" in rules.reason("https://example.org/")
    assert rules.reason("ftp://localhost:8000/").startswith("AEL's browser opens http and https pages")
    assert rules.public()["cookie_hosts"] == [{"host": "example.com", "subdomains": True},
                                              {"host": "localhost", "subdomains": False}]


def test_robots_txt_is_asked_for_page_loads_but_not_for_a_form_s_post(robots):
    rules = bw.Rules("r1", "g" * 24)
    rules.update(lambda u: True, [SITE], web.WebConfig())
    assert rules.reason(HOME, "GET", robots=robots) is None
    assert rules.reason(f"{HOME}account", "POST", robots=robots) is None
    assert robots.checked == [HOME]


def test_the_gate_answers_for_the_window_s_run_and_forgets_it_at_the_end(robots):
    hub = bw.AppBrowsing()
    rules = hub.rules_for("r1")
    rules.update(lambda u: u.startswith(HOME), [SITE], web.WebConfig())
    assert hub.decide(rules.gate, HOME, "GET") is None
    assert "not one of the sites" in hub.decide(rules.gate, "http://localhost:9000/", "GET")
    assert rules.blocked and rules.blocked[-1].startswith("http://localhost:9000/")
    hub.end("r1")
    assert hub.decide(rules.gate, HOME, "GET") == "no run has this browser window any more"


# ---------------------------------------------------------------- what asks

def test_a_submit_asks_and_then_does_what_the_person_saw(app, store):
    doc = compile_src(OPEN + 'step save { use browser.click ref: "e3" }\noutput { url = save.url }')
    first = run(doc, store, grants=started())
    assert first.status == "waiting" and first.pending_approvals == ["save"]
    assert app.acts == []
    [ask] = store.approvals(first.run_id)
    assert "may not be undone" in ask["reason"] and "submits a form to localhost" in ask["reason"]
    preview = ask["preview"]
    assert preview["kind"] == "browser" and preview["element"]["name"] == "Save changes"
    assert preview["site"] == "localhost" and preview["risk"]
    store.decide(first.run_id, "save", True, "tester")
    done = run(doc, store, run_id=first.run_id, grants=started())
    assert done.ok, done.error
    [click] = app.acts
    assert click["ref"] == "e3" and click["expect"] == "fp-Save changes"


@pytest.mark.parametrize("step,why", [
    ('use browser.click ref: "e5"', "Delete account"),
    ('use browser.type ref: "e1" text: "x" submit: true', "submits a form"),
    ('use browser.press ref: "e1" keys: ["Enter"]', "submits a form"),
    ('use browser.press keys: ["Control", "Enter"]', "Ctrl or Cmd with Enter"),
])
def test_risky_steps_ask(app, store, step, why):
    doc = compile_src(OPEN + f"step x {{ {step} }}")
    r = run(doc, store, grants=started())
    assert r.pending_approvals == ["x"], r.error
    assert why in store.approvals(r.run_id)[0]["reason"]
    assert app.acts == []


def test_every_step_asks_when_the_policy_says_so_but_scrolling_does_not(app, store):
    doc = compile_src(OPEN + 'step a { use browser.scroll }\nstep b { use browser.click ref: "e6" }')
    r = run(doc, store, pol=policy({"approve": "every"}), grants=started())
    assert r.pending_approvals == ["b"]
    assert [a["action"] for a in app.acts] == ["scroll"]
    assert "every browser action" in store.approvals(r.run_id)[0]["reason"]


@pytest.mark.parametrize("ref,what", [("e2", "a password field"), ("e7", "cc-number")])
def test_the_agent_never_types_a_password_or_a_card_number(app, store, ref, what):
    doc = compile_src(OPEN + f'step t {{ use browser.type ref: "{ref}" text: "hunter2" }}')
    r = run(doc, store, grants=started())
    assert r.status == "failed" and r.error["type"] == "SecretField" and what in r.error["message"]
    assert "human.handoff" in r.error["message"]
    assert app.acts == []


def test_a_page_that_changed_since_the_approval_is_not_acted_on(app, store):
    doc = compile_src(OPEN + 'step save { use browser.click ref: "e3" }')
    first = run(doc, store, grants=started())
    store.decide(first.run_id, "save", True, "tester")
    app.error = "changed"
    r = run(doc, store, run_id=first.run_id, grants=started())
    assert r.status == "failed" and r.error["type"] == "TargetChanged"


def test_a_window_the_person_has_refuses_the_agent_s_steps(app, store):
    doc = compile_src(OPEN)
    app.error = "taken_over"
    r = run(doc, store, grants=started())
    assert r.status == "failed" and r.error["type"] == "TakenOver"


def test_without_the_desktop_app_the_tools_say_where_they_run(store, robots):
    bw.install(None)
    doc = compile_src(OPEN)
    r = run(doc, store, grants=started())
    assert r.status == "failed" and r.error["type"] == "BrowserUnavailable" and "desktop app" in r.error["message"]


# ---------------------------------------------------------------- risk, judged on the element

@pytest.mark.parametrize("action,element,args,asks", [
    ("click", facts("Save", submits=True, form=POST), {}, True),
    ("click", facts("Go", submits=True, form=GET), {}, False),
    ("click", facts("Close", submits=True, form={"method": "dialog", "action": None}), {}, False),
    ("click", facts("Buy now"), {}, True),
    ("click", facts("Sign up"), {}, True),
    ("click", facts("Read more"), {}, False),
    ("type", facts("Note", editable=True, multiline=True), {"submit": True}, True),
    ("type", facts("Name", editable=True, form=POST), {}, False),
    ("press", facts("Name", editable=True, form=POST), {"keys": ["tab"]}, False),
    ("press", facts("Name", editable=True, form=POST), {"keys": ["control", "a"]}, False),
    ("press", facts("Name", editable=True, form=POST), {"keys": ["alt", "s"]}, True),
    ("press", facts("Delete it", role="button"), {"keys": ["enter"]}, True),
    ("press", {}, {"keys": ["k"]}, True),
    ("upload", facts("Attach", file_input=True), {"files": ["a.pdf"]}, True),
    ("hover", facts("Delete account"), {}, False),
    ("scroll", None, {}, False),
])
def test_risk(action, element, args, asks):
    assert (bw.risk(action, element, args) is not None) is asks


def test_secret_fields():
    assert bw.secret_field(facts("Password", input_type="password")) == "a password field"
    assert "one-time-code" in bw.secret_field(facts("Code", input_type="text", autocomplete="one-time-code"))
    assert "pin" in bw.secret_field(facts("Your PIN", input_type="text")).lower()
    assert bw.secret_field(facts("Email", input_type="email")) is None


def test_refs_and_tabs_are_checked():
    assert bw.check_ref("12") == "e12" and bw.check_ref("[e3]") == "e3"
    assert bw.check_tab(None) is None and bw.check_tab("2") == "t2"
    for bad in ("x1", "e", "e123456", "#"):
        with pytest.raises(Exception):
            bw.check_ref(bad)


def test_the_app_s_elements_are_cleaned():
    raw = {**facts("A" * 1000), "form": {"method": "PUT", "action": "x"}, "editable": "yes", "extra": 1}
    clean = bw.clean_element(raw)
    assert len(clean["name"]) == 300 and clean["form"]["method"] == "post" and clean["editable"] is False
    assert "extra" not in clean and bw.clean_element("nope") is None


# ---------------------------------------------------------------- handing the window over

def test_human_handoff_gives_the_window_to_the_person_and_waits(app, store):
    doc = compile_src(OPEN + f'''
step sign_in {{ use human.handoff reason: "Sign in to the shop" url: "{HOME}login" }}
step after {{ use browser.read }}
output {{ done = sign_in.done  text = after.text }}
''')
    first = run(doc, store, grants=started())
    assert first.status == "waiting" and first.pending_questions == ["sign_in"]
    [handoff] = app.handoffs
    q = store.question(first.run_id, "sign_in")
    assert handoff["node"] == "sign_in" and handoff["args_hash"] == q["args_hash"]
    assert handoff["reason"] == "Sign in to the shop" and handoff["url"] == f"{HOME}login"
    value, grants = person.check_answer("human.handoff", q["request"], {"done": True, "note": "signed in"}, base="/")
    assert value == {"done": True, "note": "signed in"} and not grants.grants
    store.answer(first.run_id, "sign_in", "answered", value, "tester", q["args_hash"])
    done = run(doc, store, run_id=first.run_id, grants=started())
    assert done.ok, done.error
    assert done.outputs == {"done": True, "text": "Welcome to the shop"}


def test_a_handoff_to_a_site_the_run_may_not_use_is_refused(app, store):
    doc = compile_src('step h { use human.handoff reason: "Pay" url: "https://pay.example.org/" }')
    r = run(doc, store, grants=started())
    assert r.status == "failed" and r.error["type"] == "PermissionDenied"
    assert app.handoffs == []


@pytest.mark.parametrize("request_,ok", [
    ({"reason": "Sign in"}, True),
    ({"reason": "Sign in", "url": HOME}, True),
    ({"reason": ""}, False),
    ({"reason": "x", "url": "file:///etc/passwd"}, False),
])
def test_handoff_requests_are_checked(request_, ok):
    if ok:
        person.check_request("human.handoff", request_)
    else:
        with pytest.raises(AnswerError):
            person.check_request("human.handoff", request_)


@pytest.mark.parametrize("answer", [{"done": False}, {"done": True, "secret": "x"}, "yes", {"done": True, "note": 5}])
def test_handoff_answers_are_checked(answer):
    with pytest.raises(AnswerError):
        person.check_answer("human.handoff", {"reason": "x"}, answer, base="/")


# ---------------------------------------------------------------- the plan's sites

@pytest.mark.parametrize("site,ok", [
    ("shop.example.com", True), ("*.example.com", True), (SITE, True), ("https://shop.example.com/account", True),
    ("*.com", False), ("a.*.com", False), ("lnkd.in", False), ("", False),
])
def test_start_grants_check_each_site(site, ok):
    if ok:
        normalised, _ = person.start_grants({"sites": [site]}, "/")
        assert person.start_grant_set(normalised).allows(bw.SCOPE, None, "/")
    else:
        with pytest.raises(AnswerError):
            person.start_grants({"sites": [site]}, "/")


def test_the_plan_lists_the_workflow_s_sites():
    doc = compile_src(OPEN, sites=(SITE, "shop.example.com"))
    assert plan_sites(doc, "w") == [SITE, "shop.example.com"]


def test_the_planner_gives_browser_blocks_the_sites_of_the_request():
    assert blocks.sites_in("Order more paper on shop.example.com and pay at billing.example.org; "
                           f"test it on {SITE} first") == ["shop.example.com", "billing.example.org", SITE]
    assert blocks.sites_in("no site here, just words. And a sentence.") == []



# ---------------------------------------------------------------- through `ael serve`

SITES_SRC = ('workflow w { permissions { web.act: ["localhost:8000"] }\n'
             '  step o { use browser.open url: "http://localhost:8000/" }\n'
             '  step r { use browser.read } }\n')


def test_the_plan_card_gets_the_sites_and_start_may_grant_only_those(serve):
    client = serve()
    status, _, compiled = client.post("/v1/compile", {"source": SITES_SRC})
    assert status == 200 and compiled["sites"] == {"w": [SITE]}
    needs = [n for s in compiled["steps"]["w"] for n in s["needs"] if n["scope"] == bw.SCOPE]
    assert needs and all(n["granted"] == "granted" for n in needs)
    for sites in (["shop.example.com"], ["linkedin.com"]):
        status, _, data = client.post("/v1/runs", {"source": SITES_SRC, "workflow": "w", "inputs": {}, "mode": "run",
                                                   "grants": {"sites": sites}}, presence=True)
        assert status in (400, 422) and data["error"]["code"] in ("bad_grants", "bad_answer", "bad_field"), data
