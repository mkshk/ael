"""computer.*: seeing the screen and acting on it through the desktop app (see ael.computer, decision 0012).

Every action has a preview (`<name>_preview`), which the engine computes before it decides whether to ask: it
resolves the target to a point, the app and the element there, and says whether the action is irreversible.
The action then does exactly what the preview showed: the app's helper refuses it if the app or element at
that point is no longer the one the preview found.
"""
from __future__ import annotations

import base64
import os
import tempfile

from ... import computer as cu
from ...hands.common import MAX_SCROLL, MAX_TEXT, Refused, check_keys
from ...runtime.errors import CapabilityError, PermissionDenied

LONGEST = 1288  # the scaled screenshot's longest side, for the vision role


def _config(ctx) -> cu.ComputerConfig:
    policy = getattr(ctx, "policy", None)
    return getattr(policy, "computer", None) or cu.ComputerConfig()


def _scope(ctx) -> dict:
    return cu.scope_of(ctx.permissions, _config(ctx))


def _check_app(target: dict, ctx, doing: str = "act on") -> None:
    """Refuse AEL's own windows, denied apps and windows, and apps outside the grant."""
    name = target.get("name") or target.get("app") or "that window"
    if target.get("protected"):
        raise PermissionDenied(f"computer use: {name} is AEL's own window, and AEL never acts on itself")
    why = cu.denied(target, _config(ctx))
    if why:
        raise PermissionDenied(f"computer use does not {doing} it: {why}")
    apps = ctx.permissions.grants.get(cu.SCOPE, [])
    if not cu.granted(target, apps):
        raise PermissionDenied(f"computer use: {name} is outside this run's computer.control grant "
                               f"({', '.join(apps) or 'none'})")


def _shot(raw, box) -> dict | None:
    if isinstance(raw, dict) and isinstance(raw.get("id"), str) and len(raw["id"]) <= 64:
        return {"id": raw["id"], "box": [int(v) for v in box]}
    return None


def _ended(ctx, exc: CapabilityError) -> None:
    """The app says the run's session is over: the next call asks for a new one."""
    if exc.type in ("SessionEnded", "Stopped"):
        hub = cu.app_computer()
        if hub is not None:
            hub.end_session(ctx.run_id)


def _request(ctx, op: str, timeout_s: float = cu.ACT_TIMEOUT_S, **fields) -> dict:
    hub = cu.hub_or_fail()
    try:
        return hub.request(op, ctx.run_id, timeout_s, scope=_scope(ctx), **fields)
    except CapabilityError as exc:
        _ended(ctx, exc)
        raise


def _display(args: dict, ctx) -> int | None:
    """The display to look at: the argument (from 1), else the one the run's last observation showed."""
    value = args.get("display")
    if value is None:
        seen = cu.hub_or_fail().observations.get(ctx.run_id)
        return seen.get("display") if seen else None
    if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= cu.MAX_DISPLAYS:
        raise _bad(f"computer use: display is a number from 1 to {cu.MAX_DISPLAYS}, as computer.observe lists them")
    return value


def _screenshot(ctx, coords: str, display: int | None = None) -> tuple[dict, str, tuple[int, int], tuple[int, int]]:
    answer = _request(ctx, "observe", cu.OBSERVE_TIMEOUT_S, tree=False, display=display,
                      image={"longest": LONGEST, "grid": 28 if coords == "pixels" else 1})
    focus = cu.clean_target(answer.get("focus"))
    _check_app(focus, ctx, "look at")
    png, size = cu.decode_image(answer)
    screen = cu.screen_of(answer)
    if not size[0] or not size[1]:
        size = cu.image_size(screen[0], screen[1], coords, LONGEST)
    return answer, png, size, screen


def _ocr_lines(ctx, display: int | None = None) -> tuple[list[dict], dict, tuple[int, int]] | None:
    """The lines of text on a fresh full-size screenshot (ael.ocr), the observe answer and the screen's size; None
    when this machine has no OCR or it failed (the caller goes on without it). The screenshot is written to a
    private temporary file for the OCR engine, and deleted at once."""
    from ... import ocr

    if ocr.engine() is None:
        return None
    answer = _request(ctx, "observe", cu.OBSERVE_TIMEOUT_S, tree=False, display=display,
                      image={"longest": cu.OCR_LONGEST, "grid": 1})
    _check_app(cu.clean_target(answer.get("focus")), ctx, "look at")
    data, _ = cu.decode_image(answer)
    screen = cu.screen_of(answer)
    raw = base64.b64decode(data)
    fd, path = tempfile.mkstemp(prefix="ael-screen-", suffix=".png" if raw.startswith(b"\x89PNG") else ".jpg")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
        lines = ocr.screen_lines(path)
    except ocr.OcrError as exc:
        ctx.log("ocr failed", error=exc.message[:200])
        return None
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    return lines, answer, screen


# ---------------------------------------------------------------- reading the screen

def observe(args: dict, ctx) -> dict:
    display = args.get("display")
    if display is not None:
        display = _display(args, ctx)
    answer = _request(ctx, "observe", cu.OBSERVE_TIMEOUT_S, tree=True, image=None, display=display)
    focus = cu.clean_target(answer.get("focus"))
    screen, origin = cu.screen_of(answer), cu.origin_of(answer)
    shown, displays = cu.displays_of(answer)
    raw = answer.get("elements") if isinstance(answer.get("elements"), list) else []
    elements = [e for e in map(cu.clean_element, raw[:cu.MAX_ELEMENTS]) if e is not None]
    note = answer.get("note")[:500] if isinstance(answer.get("note"), str) else None
    shot = answer.get("shot") if isinstance(answer.get("shot"), dict) else None
    refused, via = False, "tree"
    try:
        _check_app(focus, ctx, "look at")
    except PermissionDenied as exc:  # say so, and show none of it
        elements, note, refused = [], exc.message, True
    if not elements and not refused:  # an app without an accessibility tree: the text OCR reads on the screen
        got = _ocr_lines(ctx, shown)
        if got is not None and got[0]:
            lines, seen, screen = got
            origin = cu.origin_of(seen)
            elements = [{"role": "text", "name": line["text"][:300], "box": cu.ocr_box(line["box"], screen, origin),
                         "focused": False, "password": False} for line in lines[:cu.MAX_ELEMENTS]]
            shot = seen.get("shot") if isinstance(seen.get("shot"), dict) else None
            via = "ocr"
            note = ("this app shows AEL no elements: these are the lines of text OCR read on the screen, with "
                    "approximate boxes")
    if not elements and not note:
        note = ("this app shows AEL no elements: describe the target instead (computer.click with a description), "
                "or ask computer.look")
    observation = {"focus": focus, "screen": screen, "origin": origin, "display": shown, "displays": displays,
                   "elements": elements, "note": note, "shot": shot, "via": via}
    cu.hub_or_fail().remember(ctx.run_id, observation)
    ctx.log("observed", app=focus.get("name") or focus.get("app"), elements=len(elements))
    return cu.summary(observation)


def look(args: dict, ctx) -> dict:
    question = str(args["question"]).strip()
    if not question or len(question) > 2000:
        raise CapabilityError("computer.look: the question must be 1 to 2000 characters", type="InputError",
                              retryable=False)
    role = cu.role_for(ctx.models)
    _, png, _, _ = _screenshot(ctx, cu.convention(role), _display(args, ctx))
    answer = cu.ask_question(role, ctx.models, png, question)
    ctx.log("looked", role=role.name, model=role.model)
    return {"answer": answer}


def observe_preview(args: dict, ctx) -> dict:
    return {"action": "observe"}


def look_preview(args: dict, ctx) -> dict:
    return {"action": "look", "question": str(args.get("question", ""))[:2000]}


# ---------------------------------------------------------------- finding the target

def _resolve(target, ctx, action: str) -> cu.Resolved:
    """A point, and who is there now: an element of the last observation, by its id or its exact name, or else a
    description the vision role finds on a fresh screenshot."""
    hub = cu.hub_or_fail()
    ref = cu.element_ref(target)
    if ref is None and isinstance(target, str) and target.strip():
        ref = cu.named(hub.observations.get(ctx.run_id), target.strip()[:300])
    if ref is not None:
        element, seen = hub.element(ctx.run_id, ref)
        point = cu.centre(element["box"])
        at = cu.clean_target(_request(ctx, "target", x=point[0], y=point[1]))
        _check_app(at, ctx)
        if seen["focus"].get("pid") is not None and at["pid"] != seen["focus"]["pid"]:
            raise CapabilityError(f"computer use: another window is over e{ref} now ({at.get('name') or 'unknown'}); "
                                  "observe again", type="TargetChanged", retryable=False)
        return cu.Resolved(action, point, at, element, _shot(seen.get("shot"), element["box"]),
                           seen.get("via") or "tree", extra={"expect": _expect(at)})
    description = str(target).strip()
    if not description or len(description) > 300:
        raise CapabilityError("computer use: a target is an element id from computer.observe (e12) or a short "
                              "description", type="InputError", retryable=False)
    display = _display({}, ctx)  # the display the run last observed
    found = _ocr_find(description, ctx, action, display)  # its text on the screen, before the vision model
    if found is not None:
        return found
    role = cu.role_for(ctx.models)
    coords = cu.convention(role)
    answer, png, size, screen = _screenshot(ctx, coords, display)
    text = cu.ask_point(role, ctx.models, png, description, coords, size)
    point = cu.parse_point(text, coords, size, screen, cu.origin_of(answer))
    if point is None:
        raise CapabilityError(f"computer use: the vision model did not find {description!r} on the screen",
                              type="TargetNotFound", retryable=False)
    at = cu.clean_target(_request(ctx, "target", x=point[0], y=point[1]))
    _check_app(at, ctx)
    box = at["element"]["box"] if at["element"] else [point[0] - 80, point[1] - 40, 160, 80]
    ctx.log("grounded", description=description, x=point[0], y=point[1], model=role.model)
    return cu.Resolved(action, point, at, at["element"], _shot(answer.get("shot"), box), "vision", description,
                       extra={"expect": _expect(at)})


def _ocr_find(description: str, ctx, action: str, display: int | None = None) -> cu.Resolved | None:
    """The one place on the screen whose text the description names (OCR), or None: no OCR here, no such text,
    or the text in more than one place (then the vision model, which sees the layout, decides)."""
    query = cu.ocr_query(description)
    if query is None:
        return None
    got = _ocr_lines(ctx, display)
    if got is None:
        return None
    lines, answer, screen = got
    hits = cu.ocr_matches(lines, query)
    if len(hits) != 1:
        ctx.log("ocr", description=description, matches=len(hits))
        return None
    text, frac = hits[0]
    box = cu.ocr_box(frac, screen, cu.origin_of(answer))
    point = cu.centre(box)
    at = cu.clean_target(_request(ctx, "target", x=point[0], y=point[1]))
    _check_app(at, ctx)
    # judged on the text found too: a hit test can stop at an unnamed part of a button
    element = (at["element"] if at["element"] is not None and at["element"]["name"]
               else {"role": "text", "name": text[:300], "box": box, "focused": False, "password": False})
    ctx.log("found by OCR", description=description, x=point[0], y=point[1])
    return cu.Resolved(action, point, at, element, _shot(answer.get("shot"), box), "ocr", description,
                       extra={"expect": _expect(at)})


def _expect(at: dict) -> dict:
    """What the helper must find at the point when it acts: the same app, and the same element if it named one."""
    expect: dict = {"pid": at["pid"]}
    if at["element"] is not None:
        expect["element"] = {"role": at["element"]["role"], "name": at["element"]["name"]}
    return expect


def _focus(ctx) -> dict:
    at = cu.clean_target(_request(ctx, "target", x=None, y=None))
    _check_app(at, ctx)
    return at


# ---------------------------------------------------------------- previews: what the person is shown

def click_preview(args: dict, ctx) -> dict:
    _button_and_count(args)
    r = _resolve(args["target"], ctx, "click")
    # Judged on every element known at the point: what the helper hits there now, and what the observation (or
    # the vision model) named. A hit test can stop at an unnamed part of a button; that must not hide its name.
    why = None
    for element in (r.target["element"], r.element):
        why = why or cu.irreversible("click", element, r.target["focus"]["element"], args, r.description)
    r.extra.update({"button": args.get("button") or "left", "count": args.get("count") or 1})
    return r.preview(why)


def type_preview(args: dict, ctx) -> dict:
    text = _text(args)
    at = _focus(ctx)
    element = at["focus"]["element"]
    if element is not None and element["password"]:
        raise PermissionDenied("computer use never types into a password field, so an agent never types a secret")
    why = cu.irreversible("type", None, element, args)
    r = cu.Resolved("type", None, at, element, None, "focus", extra={"expect": {"pid": at["pid"]}, "text": text})
    return r.preview(why, unknown_focus=element is None)


def key_preview(args: dict, ctx) -> dict:
    keys = _keys(args)
    at = _focus(ctx)
    element = at["focus"]["element"]
    why = cu.irreversible("key", None, element, {"keys": keys})
    r = cu.Resolved("key", None, at, element, None, "focus", extra={"expect": {"pid": at["pid"]}, "keys": keys})
    return r.preview(why)


def scroll_preview(args: dict, ctx) -> dict:
    dy, dx = _notches(args)
    target = args.get("target")
    if target is None or target == "":
        hub = cu.hub_or_fail()
        seen = hub.observations.get(ctx.run_id)
        if seen is None:
            raise CapabilityError("computer.scroll: name a target, or call computer.observe first", type="InputError",
                                  retryable=False)
        origin = seen.get("origin") or (0, 0)
        point = (origin[0] + seen["screen"][0] // 2, origin[1] + seen["screen"][1] // 2)
        at = cu.clean_target(_request(ctx, "target", x=point[0], y=point[1]))
        _check_app(at, ctx)
        r = cu.Resolved("scroll", point, at, at["element"], None, "screen", extra={"expect": {"pid": at["pid"]}})
    else:
        r = _resolve(target, ctx, "scroll")
        r.extra["expect"] = {"pid": r.target["pid"]}  # scrolling moves the content: the element may change
    r.extra.update({"dy": dy, "dx": dx})
    return r.preview(None)


# ---------------------------------------------------------------- actions

def _act(ctx, preview: dict, action: dict) -> dict:
    _request(ctx, "act", action=action, expect=preview.get("expect"))
    app = preview.get("app") or {}
    out = {"action": action["action"], "app": app.get("name") or app.get("app"),
           "element": cu.describe_element(preview.get("element")), "x": None, "y": None}
    if preview.get("point"):
        out["x"], out["y"] = preview["point"]
    ctx.log("acted", **{k: v for k, v in out.items() if v is not None})
    return out


def click(args: dict, ctx) -> dict:
    p = ctx.preview or click_preview(args, ctx)
    button, count = _button_and_count(args)
    return _act(ctx, p, {"action": "click", "x": p["point"][0], "y": p["point"][1], "button": button, "count": count})


def type(args: dict, ctx) -> dict:  # noqa: A001 - the capability's name
    p = ctx.preview or type_preview(args, ctx)
    return _act(ctx, p, {"action": "type", "text": _text(args)})


def key(args: dict, ctx) -> dict:
    p = ctx.preview or key_preview(args, ctx)
    return _act(ctx, p, {"action": "key", "keys": _keys(args)})


def scroll(args: dict, ctx) -> dict:
    p = ctx.preview or scroll_preview(args, ctx)
    dy, dx = _notches(args)
    return _act(ctx, p, {"action": "scroll", "x": p["point"][0], "y": p["point"][1], "dy": dy, "dx": dx})


# ---------------------------------------------------------------- apps

def _app_name(args: dict) -> str:
    name = args.get("app")
    if not isinstance(name, str) or not name.strip() or len(name) > 200:
        raise _bad("computer.open_app: app is an app's name, 1 to 200 characters")
    return " ".join(name.split())


def open_app_preview(args: dict, ctx) -> dict:
    name = _app_name(args)
    answer = _request(ctx, "apps", cu.APPS_TIMEOUT_S, query=name)
    raw = answer.get("apps") if isinstance(answer.get("apps"), list) else []
    app = cu.pick_app([a for a in map(cu.clean_app, raw[:20]) if a is not None], name)
    target = {"pid": None, "app": app["id"], "name": app["name"], "title": None, "aliases": app["aliases"],
              "element": None, "focus": {"pid": None, "element": None}, "protected": app["protected"]}
    _check_app(target, ctx, "open")
    r = cu.Resolved("open", None, target, None, None, "apps", extra={"open": app["id"], "running": app["running"]})
    return r.preview(None)


def open_app(args: dict, ctx) -> dict:
    p = ctx.preview or open_app_preview(args, ctx)
    answer = _request(ctx, "act", cu.OPEN_TIMEOUT_S, action={"action": "open", "app": p["open"]}, expect=None)
    at = cu.clean_target(answer.get("target"))
    how = answer.get("how") if answer.get("how") in ("launched", "focused", "opened") else "opened"
    note = answer.get("note")[:300] if isinstance(answer.get("note"), str) else None
    out = {"app": (p.get("app") or {}).get("name") or p["open"], "how": how,
           "front": at.get("name") or at.get("app"), "title": at.get("title"), "note": note}
    ctx.log("opened", app=out["app"], how=how)
    return out


# ---------------------------------------------------------------- the clipboard (no session; each call asks)

def _clipboard_text(args: dict) -> str:
    text = args.get("text")
    if not isinstance(text, str) or not text or len(text) > cu.MAX_CLIPBOARD:
        raise _bad(f"computer.clipboard_write: text must be 1 to {cu.MAX_CLIPBOARD} characters")
    return text


def clipboard_read_preview(args: dict, ctx) -> dict:
    return {"action": "clipboard_read"}


def clipboard_write_preview(args: dict, ctx) -> dict:
    text = _clipboard_text(args)
    return {"action": "clipboard_write", "text": text[:2000], "characters": len(text)}


def clipboard_read(args: dict, ctx) -> dict:
    answer = _request(ctx, "clipboard", action="read")
    text = answer.get("text") if isinstance(answer.get("text"), str) else ""
    truncated = answer.get("truncated") is True or len(text) > cu.MAX_CLIPBOARD
    ctx.log("clipboard read", characters=len(text))
    return {"text": text[:cu.MAX_CLIPBOARD], "truncated": truncated}


def clipboard_write(args: dict, ctx) -> dict:
    text = _clipboard_text(args)
    _request(ctx, "clipboard", action="write", text=text)
    ctx.log("clipboard written", characters=len(text))
    return {"characters": len(text)}


# ---------------------------------------------------------------- arguments

def _bad(message: str) -> CapabilityError:
    return CapabilityError(message, type="InputError", retryable=False)


def _button_and_count(args: dict) -> tuple[str, int]:
    button, count = args.get("button") or "left", args.get("count") or 1
    if button not in ("left", "right", "middle"):
        raise _bad("computer.click: button must be left, right or middle")
    if count not in (1, 2, 3):
        raise _bad("computer.click: count must be 1, 2 or 3")
    return button, count


def _text(args: dict) -> str:
    text = args.get("text")
    if not isinstance(text, str) or not text or len(text) > MAX_TEXT:
        raise _bad(f"computer.type: text must be 1 to {MAX_TEXT} characters")
    return text


def _keys(args: dict) -> list[str]:
    try:
        return check_keys(args.get("keys"))
    except Refused as exc:
        raise _bad(f"computer.key: {exc}") from None


def _notches(args: dict) -> tuple[int, int]:
    dy, dx = args.get("dy") or 0, args.get("dx") or 0
    if not all(isinstance(v, int) and not isinstance(v, bool) and abs(v) <= MAX_SCROLL for v in (dy, dx)):
        raise _bad(f"computer.scroll: dy and dx are whole notches, at most {MAX_SCROLL}")
    if not dy and not dx:
        raise _bad("computer.scroll: give dy (down is positive) or dx (right is positive)")
    return dy, dx
