"""browser.*: `browser.fetch` renders one page and reads it (ael.browser); the other tools drive a browser window
the desktop app opens for the run, on the sites it may act on (ael.browsing, decision 0024).

Each action on an element has a preview (`<name>_preview`) the engine computes before it runs: the element's facts
from the page, and `risk`, why the step may not be undone. A preview with a risk asks the person; the step then does
exactly what they saw, or nothing if the page has changed."""
from __future__ import annotations

import base64
import os
import re
import shutil
import tempfile

from ... import browser, browsing as bw, web
from ...runtime.errors import CapabilityError, PermissionDenied

MAX_DOWNLOAD_BYTES = 500_000_000
FILE_NAME = re.compile(r"[^A-Za-z0-9._ ()+-]+")


def fetch(args: dict, ctx) -> dict:
    policy = getattr(ctx, "policy", None)
    config = policy.browser if policy is not None else browser.BrowserConfig()
    web_config = policy.web if policy is not None else web.WebConfig()
    return browser.fetch(args["url"], config, web_config, lambda url: ctx.allowed("web.browse", url), log=ctx.log)


# ---------------------------------------------------------------- the run's window

def _session(ctx) -> tuple[bw.AppBrowsing, bw.Rules]:
    """The app, and the run's rules as this call's grants have them (a site granted since counts now)."""
    hub = bw.hub_or_fail()
    rules = hub.rules_for(ctx.run_id)
    policy = getattr(ctx, "policy", None)
    web_config = policy.web if policy is not None else web.WebConfig()
    patterns = list(ctx.permissions.grants.get(bw.SCOPE, []))
    rules.update(lambda url: ctx.allowed(bw.SCOPE, url), patterns, web_config)
    return hub, rules


def _request(ctx, op: str, timeout_s: float = bw.ACT_TIMEOUT_S, **fields) -> dict:
    hub, rules = _session(ctx)
    return hub.request(op, ctx.run_id, rules, timeout_s, **fields)


def _tab(args: dict) -> str | None:
    return bw.check_tab(args.get("tab"))


def _int(value, lo: int, hi: int, default: int, what: str) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
        raise CapabilityError(f"{what} must be a whole number from {lo} to {hi}", type="InputError", retryable=False)
    return value


def _page(answer: dict) -> dict:
    """The tab, its URL and title from an answer of the app, checked."""
    tab = answer.get("tab") if isinstance(answer.get("tab"), str) and bw.TAB.fullmatch(answer["tab"]) else None
    url = answer.get("url") if isinstance(answer.get("url"), str) else ""
    title = answer.get("title") if isinstance(answer.get("title"), str) else ""
    return {"tab": tab or "t1", "url": url[:2000], "title": title[:300] or None}


def _dialogs(answer: dict) -> list[str]:
    raw = answer.get("dialogs")
    return [str(d)[:500] for d in raw[:10]] if isinstance(raw, list) else []


def _on_site(ctx, url: str) -> None:
    """The agent reads and acts only on pages of the run's sites (the person may have gone elsewhere while the
    window was theirs)."""
    if url in ("", "about:blank"):
        return
    if web.denied(url) is not None or not ctx.allowed(bw.SCOPE, url):
        raise PermissionDenied(f"the tab shows {url[:200]}, which is not one of the sites this task may use "
                               "(web.act): navigate back to one of them first")


def _go(ctx, url: str, op: str, **fields) -> dict:
    hub, rules = _session(ctx)
    web.refuse_denied(url)
    why = rules.check(url)
    if why is not None:
        raise PermissionDenied(f"browser: {url[:300]}: {why}")
    config = rules.web
    web.PACER.wait(url, config.min_interval_ms / 1000)
    answer = hub.request(op, ctx.run_id, rules, bw.LOAD_TIMEOUT_S, url=url, **fields)
    out = _page(answer)
    status = answer.get("status")
    out["status"] = status if isinstance(status, int) and not isinstance(status, bool) and 0 <= status < 1000 else 0
    out["dialogs"] = _dialogs(answer)
    ctx.log("navigated", url=out["url"], status=out["status"])
    return out


def open(args: dict, ctx) -> dict:  # noqa: A001 - the capability's name
    return _go(ctx, str(args["url"]), "navigate", tab=None, new_tab=bool(args.get("new_tab")))


def navigate(args: dict, ctx) -> dict:
    return _go(ctx, str(args["url"]), "navigate", tab=_tab(args), new_tab=False)


def _history(args: dict, ctx, direction: str) -> dict:
    answer = _request(ctx, "history", bw.LOAD_TIMEOUT_S, tab=_tab(args), direction=direction)
    out = _page(answer)
    out["status"] = 0
    out["dialogs"] = _dialogs(answer)
    return out


def back(args: dict, ctx) -> dict:
    return _history(args, ctx, "back")


def forward(args: dict, ctx) -> dict:
    return _history(args, ctx, "forward")


def reload(args: dict, ctx) -> dict:
    return _history(args, ctx, "reload")


def snapshot(args: dict, ctx) -> dict:
    limit = _int(args.get("max_chars"), 500, bw.MAX_CHARS, bw.DEFAULT_SNAPSHOT_CHARS, "browser.snapshot: max_chars")
    answer = _request(ctx, "snapshot", tab=_tab(args), max_chars=limit, filter=None)
    out = _page(answer)
    _on_site(ctx, out["url"])
    text = answer.get("text") if isinstance(answer.get("text"), str) else ""
    count = answer.get("elements")
    out.update({"text": text[:limit], "elements": count if isinstance(count, int) and count >= 0 else 0,
                "truncated": answer.get("truncated") is True or len(text) > limit, "dialogs": _dialogs(answer),
                "note": _note(answer)})
    ctx.log("snapshot", url=out["url"], elements=out["elements"], chars=len(out["text"]))
    return out


def _note(answer: dict) -> str | None:
    note = answer.get("note")
    return note[:500] if isinstance(note, str) and note else None


def find(args: dict, ctx) -> dict:
    text = str(args.get("text") or "").strip()
    if not 1 <= len(text) <= 200:
        raise CapabilityError("browser.find: text must be 1 to 200 characters", type="InputError", retryable=False)
    answer = _request(ctx, "snapshot", tab=_tab(args), max_chars=bw.DEFAULT_SNAPSHOT_CHARS, filter=text)
    out = _page(answer)
    _on_site(ctx, out["url"])
    body = answer.get("text") if isinstance(answer.get("text"), str) else ""
    out["matches"] = [line[:500] for line in body.splitlines() if line.strip()][:50]
    return out


def read(args: dict, ctx) -> dict:
    limit = _int(args.get("max_chars"), 200, bw.MAX_CHARS, 20_000, "browser.read: max_chars")
    ref = bw.check_ref(args["ref"]) if args.get("ref") else None
    answer = _request(ctx, "read", tab=_tab(args), ref=ref, max_chars=limit)
    out = _page(answer)
    _on_site(ctx, out["url"])
    text = answer.get("text") if isinstance(answer.get("text"), str) else ""
    out.update({"text": text[:limit], "truncated": answer.get("truncated") is True or len(text) > limit})
    return out


def wait(args: dict, ctx) -> dict:
    timeout = _int(args.get("timeout"), 1, 60, 10, "browser.wait: timeout")
    given = [k for k in ("text", "ref", "url") if args.get(k) not in (None, "")]
    if len(given) != 1:
        raise CapabilityError("browser.wait: give one of text, ref and url", type="InputError", retryable=False)
    text = str(args["text"])[:500] if args.get("text") else None
    ref = bw.check_ref(args["ref"]) if args.get("ref") else None
    url = str(args["url"])[:2000] if args.get("url") else None
    answer = _request(ctx, "wait", timeout + 15, tab=_tab(args), text=text, ref=ref, url=url,
                      gone=args.get("gone") is True, timeout_ms=timeout * 1000)
    out = _page(answer)
    _on_site(ctx, out["url"])
    out["found"] = answer.get("found") is True
    return out


# ---------------------------------------------------------------- acting on an element

def _inspect(ctx, tab: str | None, ref: str | None) -> tuple[dict, dict]:
    answer = _request(ctx, "inspect", tab=tab, ref=ref)
    page = _page(answer)
    _on_site(ctx, page["url"])
    element = bw.clean_element(answer.get("element"))
    if element is None:
        if ref is None:
            element = {}
        else:
            raise CapabilityError(f"{ref} is not on the page any more: take a new snapshot", type="InputError",
                                  retryable=False)
    return page, element


def _preview(action: str, args: dict, ctx, ref: str | None, **extra) -> dict:
    page, element = _inspect(ctx, _tab(args), ref)
    if element.get("disabled") and action not in ("hover", "scroll"):
        raise CapabilityError(f"{bw.describe(element)} is disabled", type="InputError", retryable=False)
    preview = {"kind": "browser", "action": action, "tab": page["tab"], "url": page["url"], "title": page["title"],
               "site": bw._host(page["url"]), "ref": ref, "element": element, **extra}
    preview["risk"] = bw.risk(action, element, {**args, **extra})
    return preview


def _no_secret(element: dict) -> None:
    why = bw.secret_field(element)
    if why is not None:
        raise PermissionDenied(f"AEL never types into {why}: the person enters it themselves. Hand the window over "
                               "with human.handoff (\"sign in\", \"pay\") and wait for it back.",
                               type="SecretField")


def _text(args: dict, what: str = "text") -> str:
    text = args.get(what)
    if not isinstance(text, str) or len(text) > bw.MAX_TEXT:
        raise CapabilityError(f"browser: {what} must be text of at most {bw.MAX_TEXT} characters", type="InputError",
                              retryable=False)
    return text


def click_preview(args: dict, ctx) -> dict:
    button = args.get("button") or "left"
    if button not in ("left", "right", "middle"):
        raise CapabilityError("browser.click: button must be left, right or middle", type="InputError",
                              retryable=False)
    count = _int(args.get("count"), 1, 3, 1, "browser.click: count")
    return _preview("click", args, ctx, bw.check_ref(args["ref"]), button=button, count=count)


def type_preview(args: dict, ctx) -> dict:
    text = _text(args)
    p = _preview("type", args, ctx, bw.check_ref(args["ref"]), text=text, clear=args.get("clear") is not False,
                 submit=args.get("submit") is True)
    if not p["element"].get("editable"):
        raise CapabilityError(f"{bw.describe(p['element'])} does not take text: snapshot again for a text field",
                              type="InputError", retryable=False)
    _no_secret(p["element"])
    return p


def fill_preview(args: dict, ctx) -> dict:
    fields = args.get("fields")
    if not isinstance(fields, list) or not 1 <= len(fields) <= bw.MAX_FIELDS:
        raise CapabilityError(f"browser.fill: fields must be 1 to {bw.MAX_FIELDS} {{ref, value}} pairs",
                              type="InputError", retryable=False)
    tab = _tab(args)
    out, page = [], None
    for f in fields:
        if not isinstance(f, dict):
            raise CapabilityError("browser.fill: each field is {ref, value}", type="InputError", retryable=False)
        ref = bw.check_ref(f.get("ref"), "fields.ref")
        value = f.get("value")
        value = "true" if value is True else "false" if value is False else value
        if not isinstance(value, str) or len(value) > bw.MAX_TEXT:
            raise CapabilityError("browser.fill: each value is text", type="InputError", retryable=False)
        page, element = _inspect(ctx, tab, ref)
        if element.get("disabled"):
            raise CapabilityError(f"{bw.describe(element)} is disabled", type="InputError", retryable=False)
        if element.get("editable"):
            _no_secret(element)
        elif element.get("role") not in ("combobox", "listbox", "checkbox", "radio", "switch") and \
                element.get("tag") != "select":
            raise CapabilityError(f"browser.fill: {ref} ({bw.describe(element)}) is not a field", type="InputError",
                                  retryable=False)
        out.append({"ref": ref, "value": value, "element": element})
    assert page is not None
    return {"kind": "browser", "action": "fill", "tab": page["tab"], "url": page["url"], "title": page["title"],
            "site": bw._host(page["url"]), "fields": out, "risk": None}


def select_preview(args: dict, ctx) -> dict:
    values = args.get("values")
    if isinstance(values, str):
        values = [values]
    if not isinstance(values, list) or not 1 <= len(values) <= 50 or not all(isinstance(v, str) for v in values):
        raise CapabilityError("browser.select: values must be 1 to 50 option labels or values", type="InputError",
                              retryable=False)
    return _preview("select", args, ctx, bw.check_ref(args["ref"]), values=values)


def check_preview(args: dict, ctx) -> dict:
    return _preview("check", args, ctx, bw.check_ref(args["ref"]), checked=args.get("checked") is not False)


def press_preview(args: dict, ctx) -> dict:
    keys = bw.key_list(args.get("keys"))
    ref = bw.check_ref(args["ref"]) if args.get("ref") else None
    return _preview("press", args, ctx, ref, keys=keys)


def hover_preview(args: dict, ctx) -> dict:
    return _preview("hover", args, ctx, bw.check_ref(args["ref"]))


def scroll_preview(args: dict, ctx) -> dict:
    direction = args.get("direction") or "down"
    if direction not in ("up", "down", "left", "right"):
        raise CapabilityError("browser.scroll: direction must be up, down, left or right", type="InputError",
                              retryable=False)
    amount = _int(args.get("amount"), 1, 20, 1, "browser.scroll: amount")
    ref = bw.check_ref(args["ref"]) if args.get("ref") else None
    return _preview("scroll", args, ctx, ref, direction=direction, amount=amount)


def upload_preview(args: dict, ctx) -> dict:
    paths = args.get("paths")
    if isinstance(paths, str):
        paths = [paths]
    if not isinstance(paths, list) or not 1 <= len(paths) <= bw.MAX_FILES:
        raise CapabilityError(f"browser.upload: paths must be 1 to {bw.MAX_FILES} files", type="InputError",
                              retryable=False)
    files = []
    for p in paths:
        path = os.path.realpath(ctx.resolve(str(p)))
        ctx.require("filesystem.read", path)
        if not os.path.isfile(path):
            raise CapabilityError(f"browser.upload: {p} is not a file", type="InputError", retryable=False)
        files.append(path)
    p = _preview("upload", args, ctx, bw.check_ref(args["ref"]), files=files)
    if not p["element"].get("file_input"):
        raise CapabilityError(f"{bw.describe(p['element'])} is not a file field", type="InputError", retryable=False)
    if len(files) > 1 and not p["element"].get("multiple"):
        raise CapabilityError("browser.upload: this file field takes one file", type="InputError", retryable=False)
    return p


def download_preview(args: dict, ctx) -> dict:
    url = args.get("url")
    ref = bw.check_ref(args["ref"]) if args.get("ref") else None
    if (url is None) == (ref is None):
        raise CapabilityError("browser.download: give ref (a link or button) or url, not both", type="InputError",
                              retryable=False)
    dest = _destination(args, ctx, None)
    if ref is not None:
        p = _preview("download", args, ctx, ref, path=dest)
        p["risk"] = bw.risk("click", p["element"], {})
        return p
    url = str(url)
    web.refuse_denied(url)
    if not ctx.allowed(bw.SCOPE, url):
        raise PermissionDenied(f"browser.download: {url[:200]} is not on one of the task's sites (web.act)")
    return {"kind": "browser", "action": "download", "url": url, "site": bw._host(url), "ref": None, "element": None,
            "path": dest, "risk": None}


def _destination(args: dict, ctx, name: str | None) -> str:
    path = os.path.realpath(ctx.resolve(str(args["path"])))
    if os.path.isdir(path):
        if name is None:
            ctx.require("filesystem.write", path)
            return path
        path = os.path.join(path, name)
    ctx.require("filesystem.write", path)
    return path


def _step(answer: dict) -> dict:
    out = _page(answer)
    out.update({"navigated": answer.get("navigated") is True, "dialogs": _dialogs(answer), "note": _note(answer)})
    return out


def _act(ctx, preview: dict, **fields) -> dict:
    element = preview.get("element") or {}
    answer = _request(ctx, "act", tab=preview.get("tab"), action=preview["action"], ref=preview.get("ref"),
                      expect=element.get("fingerprint"), **fields)
    out = _step(answer)
    ctx.log("acted", action=preview["action"], ref=preview.get("ref"), url=out["url"])
    return out


def click(args: dict, ctx) -> dict:
    p = ctx.preview or click_preview(args, ctx)
    return _act(ctx, p, button=p.get("button", "left"), count=p.get("count", 1))


def type(args: dict, ctx) -> dict:  # noqa: A001 - the capability's name
    p = ctx.preview or type_preview(args, ctx)
    return _act(ctx, p, text=p["text"], clear=p.get("clear", True), submit=p.get("submit", False))


def fill(args: dict, ctx) -> dict:
    p = ctx.preview or fill_preview(args, ctx)
    answer = _request(ctx, "act", tab=p.get("tab"), action="fill", ref=None, expect=None,
                      fields=[{"ref": f["ref"], "value": f["value"], "expect": f["element"].get("fingerprint")}
                              for f in p["fields"]])
    out = _step(answer)
    ctx.log("acted", action="fill", fields=len(p["fields"]), url=out["url"])
    return out


def select(args: dict, ctx) -> dict:
    p = ctx.preview or select_preview(args, ctx)
    return _act(ctx, p, values=p["values"])


def check(args: dict, ctx) -> dict:
    p = ctx.preview or check_preview(args, ctx)
    return _act(ctx, p, checked=p["checked"])


def press(args: dict, ctx) -> dict:
    p = ctx.preview or press_preview(args, ctx)
    return _act(ctx, p, keys=p["keys"])


def hover(args: dict, ctx) -> dict:
    p = ctx.preview or hover_preview(args, ctx)
    return _act(ctx, p)


def scroll(args: dict, ctx) -> dict:
    p = ctx.preview or scroll_preview(args, ctx)
    return _act(ctx, p, direction=p["direction"], amount=p["amount"])


def upload(args: dict, ctx) -> dict:
    p = ctx.preview or upload_preview(args, ctx)
    return _act(ctx, p, files=p["files"])


def download(args: dict, ctx) -> dict:
    p = ctx.preview or download_preview(args, ctx)
    timeout = _int(args.get("timeout"), 5, 600, 120, "browser.download: timeout")
    folder = tempfile.mkdtemp(prefix="ael-download-")
    try:
        element = p.get("element") or {}
        answer = _request(ctx, "download", timeout + 15, tab=p.get("tab"), ref=p.get("ref"), url=p.get("url"),
                          expect=element.get("fingerprint"), dir=folder, timeout_ms=timeout * 1000)
        name = answer.get("file") if isinstance(answer.get("file"), str) else ""
        source = os.path.join(folder, os.path.basename(name))
        if not name or os.path.dirname(os.path.realpath(source)) != os.path.realpath(folder) or \
                not os.path.isfile(source):
            raise CapabilityError("browser.download: the app saved no file", type="BrowserFailed", retryable=True)
        size = os.path.getsize(source)
        if size > MAX_DOWNLOAD_BYTES:
            raise CapabilityError(f"browser.download: the file is larger than {MAX_DOWNLOAD_BYTES // 1_000_000} MB",
                                  type="LimitExceeded", retryable=False)
        suggested = answer.get("name") if isinstance(answer.get("name"), str) else name
        safe = FILE_NAME.sub("_", os.path.basename(suggested)).strip(" .")[:200] or "download"
        dest = _destination(args, ctx, safe)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.move(source, dest)
        url = answer.get("url") if isinstance(answer.get("url"), str) else None
        mime = answer.get("mime") if isinstance(answer.get("mime"), str) else None
        ctx.log("downloaded", path=dest, bytes=size)
        return {"path": dest, "name": safe, "size": size, "mime": mime[:200] if mime else None,
                "url": url[:2000] if url else None}
    finally:
        shutil.rmtree(folder, ignore_errors=True)


# ---------------------------------------------------------------- images, tabs, the window

def screenshot(args: dict, ctx) -> dict:
    dest = _destination(args, ctx, None)
    if os.path.isdir(dest):
        dest = os.path.join(dest, "page.png")
        ctx.require("filesystem.write", dest)
    if not dest.lower().endswith(".png"):
        raise CapabilityError("browser.screenshot: path must end in .png", type="InputError", retryable=False)
    folder = tempfile.mkdtemp(prefix="ael-shot-")
    try:
        answer = _request(ctx, "screenshot", tab=_tab(args), dir=folder, full_page=args.get("full_page") is True,
                          inline=None)
        page = _page(answer)
        _on_site(ctx, page["url"])
        source = os.path.join(folder, "page.png")
        if not os.path.isfile(source):
            raise CapabilityError("browser.screenshot: the app saved no image", type="BrowserFailed", retryable=True)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.move(source, dest)
        width, height = answer.get("width"), answer.get("height")
        return {"path": dest, "width": width if isinstance(width, int) else 0,
                "height": height if isinstance(height, int) else 0, "url": page["url"]}
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def look(args: dict, ctx) -> dict:
    from ... import computer as cu

    question = str(args.get("question") or "").strip()
    if not 1 <= len(question) <= 2000:
        raise CapabilityError("browser.look: the question must be 1 to 2000 characters", type="InputError",
                              retryable=False)
    role = cu.role_for(ctx.models)
    answer = _request(ctx, "screenshot", tab=_tab(args), dir=None, full_page=False, inline={"longest": 1280})
    page = _page(answer)
    _on_site(ctx, page["url"])
    image = answer.get("image")
    if not isinstance(image, str) or not image or len(image) > cu.MAX_IMAGE_CHARS:
        raise CapabilityError("browser.look: the app sent no image", type="BrowserFailed", retryable=True)
    try:
        base64.b64decode(image, validate=True)
    except ValueError:
        raise CapabilityError("browser.look: the app sent a broken image", type="BrowserFailed",
                              retryable=True) from None
    text = cu.ask_question(role, ctx.models, image, question)
    ctx.log("looked", role=role.name, model=role.model)
    return {"answer": text, "url": page["url"]}


def _tabs(answer: dict) -> dict:
    raw = answer.get("tabs") if isinstance(answer.get("tabs"), list) else []
    tabs = []
    for t in raw[:bw.MAX_TABS * 2]:
        if isinstance(t, dict):
            tabs.append({**_page(t), "active": t.get("active") is True})
    active = next((t["tab"] for t in tabs if t["active"]), None)
    return {"tabs": tabs, "active": active}


def tabs(args: dict, ctx) -> dict:
    return _tabs(_request(ctx, "tabs"))


def switch_tab(args: dict, ctx) -> dict:
    tab = bw.check_tab(args.get("tab"))
    if tab is None:
        raise CapabilityError("browser.switch_tab: tab is required (see browser.tabs)", type="InputError",
                              retryable=False)
    answer = _request(ctx, "switch_tab", tab=tab)
    out = _page(answer)
    out["status"] = 0
    out["dialogs"] = _dialogs(answer)
    return out


def close_tab(args: dict, ctx) -> dict:
    tab = bw.check_tab(args.get("tab"))
    if tab is None:
        raise CapabilityError("browser.close_tab: tab is required (see browser.tabs)", type="InputError",
                              retryable=False)
    return _tabs(_request(ctx, "close_tab", tab=tab))


def close(args: dict, ctx) -> dict:
    answer = _request(ctx, "close")
    return {"closed": answer.get("closed") is not False}
