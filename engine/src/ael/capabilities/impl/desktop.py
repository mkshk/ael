"""notify.send: a desktop notification through the app (ael.desktop)."""
from __future__ import annotations

from ... import desktop
from ...runtime.errors import CapabilityError

MAX_TITLE = 120
MAX_BODY = 1000


def notify(args: dict, ctx) -> dict:
    title = str(args["title"]).strip()
    body = str(args.get("body") or "").strip()
    if not title:
        raise CapabilityError("a notification needs a title", type="InputError", retryable=False)
    title = title if len(title) <= MAX_TITLE else title[:MAX_TITLE - 1] + "…"
    body = body if len(body) <= MAX_BODY else body[:MAX_BODY - 1] + "…"
    hub = desktop.app_desktop()
    shown = hub.notify(title, body, ctx.run_id) if hub is not None else False
    ctx.log("notified" if shown else "not shown: the desktop app is not connected", title=title)
    return {"shown": shown}
