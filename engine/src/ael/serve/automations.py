"""Automations in `ael serve`: the policy's `[[triggers]]` fire runs (docs/decisions/0014, items 8-12; ael.triggers).

- **Schedules** are checked every few seconds against the local wall clock, once per minute: a minute a clock
  change skips never comes, and a minute that repeats fires once. Times missed while the engine was not
  running (or the computer slept) are not run: they are recorded as missed.
- **Folders** use `ael watch`'s poller (ael.watch): a file that stopped changing starts one run with its path
  as the trigger's input; the same content does not start another. A file that arrives while the trigger's
  run is busy waits for the next poll.
- **Webhooks** listen on 127.0.0.1 only, on `[webhooks] port`, and only while a webhook trigger is on.
- **Mail**: IMAP IDLE for IMAP accounts (re-issued every 25 minutes, RFC 2177), and a check every 2 minutes for
  Google and Microsoft. Each message that arrives after the trigger is on starts one run with its id. Nothing
  is marked read.

One run per trigger at a time: a trigger that fires while its run has not finished (waiting for an approval
counts) is recorded as skipped. Pausing stops every trigger until it is resumed; "run now" still works. State
(last fired, runs, skipped and missed times, the mail marks) is a JSON file in the profile.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import threading
import time
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

from ..triggers import Trigger, TriggersConfig
from ..watch import Watcher, state_path
from .profile import write_private

TICK_S = 2.0
FOLDER_EVERY_S = 5.0
MAIL_EVERY_S = 120.0  # Google and Microsoft, and IMAP servers without IDLE
IDLE_S = 25 * 60
RETRY_S = 120.0
MAX_BODY = 64 * 1024
KEEP = 20  # missed and skipped times kept per trigger
MAX_CATCH_UP_MIN = 31 * 24 * 60  # how far back missed schedule times are counted


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds")


def local_minute(ts: float) -> datetime:
    """The local wall-clock minute at `ts`, without a time zone (cron matches wall time)."""
    return datetime.fromtimestamp(ts).replace(second=0, microsecond=0)


class Busy(Exception):
    pass


class Refused(Exception):
    """The trigger cannot fire: its workflow changed, does not compile, or does not take the inputs."""


class Automations:
    def __init__(self, manager, profile, *, clock: Callable[[], float] = time.time,
                 local: Callable[[float], datetime] = local_minute, tick_s: float = TICK_S,
                 folder_every_s: float = FOLDER_EVERY_S, mail_every_s: float = MAIL_EVERY_S):
        self.manager, self.profile = manager, profile
        self.clock, self.local = clock, local
        self.tick_s, self.folder_every_s, self.mail_every_s = tick_s, folder_every_s, mail_every_s
        self.lock = threading.RLock()
        self.starting: set[str] = set()  # triggers whose run is being started
        self.path = Path(profile.root) / "automations" / "state.json"
        self.state = self._load()
        self.config = TriggersConfig()
        self.policy_key: Any = None
        self.watchers: dict[str, Watcher] = {}
        self.mail: dict[str, "MailWatch"] = {}
        self.webhooks: "Webhooks | None" = None
        self.stop_event = threading.Event()
        self.thread: threading.Thread | None = None
        self.last_minute: float | None = None  # the timestamp of the last schedule check
        self.last_folder = 0.0

    # ---------------------------------------------------------------- state
    def _load(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("triggers"), dict):
                return data
        except (OSError, ValueError):
            pass
        return {"version": 1, "paused": False, "last_tick": None, "triggers": {}}

    def _save(self) -> None:
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        write_private(self.path, json.dumps(self.state, indent=1, sort_keys=True))

    def of(self, name: str) -> dict:
        return self.state["triggers"].setdefault(name, {"fired": 0, "skipped": [], "missed": [], "last_run": None,
                                                        "last_fired": None, "problem": None})

    def _keep(self, entry: dict, key: str, value: str) -> None:
        entry[key] = (entry.get(key) or [])[-(KEEP - 1):] + [value]

    @property
    def paused(self) -> bool:
        return bool(self.state.get("paused"))

    def pause(self, paused: bool) -> None:
        with self.lock:
            self.state["paused"] = bool(paused)
            self._save()
        self.reconcile(force=True)

    # ---------------------------------------------------------------- lifecycle
    def start(self) -> None:
        self.reconcile()
        self._catch_up()
        self.thread = threading.Thread(target=self._loop, name="ael-automations", daemon=True)
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=10)
        self._stop_sources(set(self.mail), webhooks=True)
        with self.lock:
            self.state["last_tick"] = self.clock()
            self._save()

    def _loop(self) -> None:
        while not self.stop_event.wait(self.tick_s):
            try:
                self.tick()
            except Exception as exc:  # noqa: BLE001 - one bad tick must not end automations
                self.manager_log("automations tick failed", error=f"{type(exc).__name__}: {exc}")

    def manager_log(self, message: str, **fields) -> None:
        log = getattr(self.manager, "log", None)
        if callable(log):
            log(message, **fields)

    # ---------------------------------------------------------------- policy
    def reconcile(self, force: bool = False) -> None:
        """Follow the policy: start and stop folder, mail and webhook sources as triggers come and go."""
        try:
            key = self.profile.policy_path.stat().st_mtime_ns
        except OSError:
            key = None
        if key == self.policy_key and not force:
            return
        try:
            policy = self.profile.policy()
            config = policy.triggers
            accounts = policy.accounts
        except Exception as exc:  # noqa: BLE001 - a broken policy stops every trigger until it is fixed
            config, accounts = TriggersConfig(), {}
            self.manager_log("automations: the policy does not load", error=str(exc)[:300])
        with self.lock:
            self.policy_key, old, self.config = key, self.config, config
            for name, trigger in config.triggers.items():
                entry = self.of(name)
                before = old.triggers.get(name)
                if not trigger.on or (before is not None and (before.account, before.mailbox) !=
                                      (trigger.account, trigger.mailbox)):
                    entry.pop("mail", None)  # turned off, or another folder: only mail from when it is on counts
        live = {t.name: t for t in config.active} if not self.paused else {}
        # folders
        for name in list(self.watchers):
            if name not in live or live[name] != old.triggers.get(name) or live[name].kind != "folder":
                self.watchers.pop(name, None)
        for name, trigger in live.items():
            if trigger.kind == "folder" and name not in self.watchers:
                where = state_path(Path(self.profile.root) / "automations", Path(trigger.folder), trigger.path,
                                   trigger.entry or "", trigger.input or "")
                fresh = not where.exists()
                watcher = Watcher(Path(trigger.folder), where, trigger.pattern, trigger.recursive)
                if fresh:  # the files already there are not new
                    try:
                        for path in watcher.files():
                            st = path.stat()
                            watcher.state["files"][str(path.relative_to(watcher.directory))] = {
                                "size": st.st_size, "mtime_ns": st.st_mtime_ns, "sha256": "", "run_id": None,
                                "status": "there before"}
                        watcher._save()
                    except OSError:
                        pass  # the folder is missing: the poll says so
                self.watchers[name] = watcher
        # mail
        gone = {n for n, w in self.mail.items() if n not in live or live[n] != w.trigger}
        self._stop_sources(gone)
        for name, trigger in live.items():
            if trigger.kind == "mail" and name not in self.mail:
                account = accounts.get(trigger.account)
                if account is not None:
                    self.mail[name] = MailWatch(self, trigger, account)
                    self.mail[name].start()
        # webhooks
        hooks = any(t.kind == "webhook" for t in live.values())
        if self.webhooks is not None and (not hooks or self.webhooks.port != config.webhook_port):
            self._stop_sources(set(), webhooks=True)
        if hooks and self.webhooks is None:
            try:
                self.webhooks = Webhooks(self, config.webhook_port)
            except OSError as exc:
                for trigger in live.values():
                    if trigger.kind == "webhook":
                        self._problem(trigger.name, f"cannot listen on 127.0.0.1:{config.webhook_port}: "
                                                    f"{exc.strerror or exc}")

    def _stop_sources(self, mail: set[str], webhooks: bool = False) -> None:
        for name in mail:
            watch = self.mail.pop(name, None)
            if watch is not None:
                watch.stop()
        if webhooks and self.webhooks is not None:
            self.webhooks.close()
            self.webhooks = None

    def _problem(self, name: str, problem: str | None) -> None:
        with self.lock:
            entry = self.of(name)
            if entry.get("problem") != problem:
                entry["problem"] = problem
                self._save()

    # ---------------------------------------------------------------- ticking
    def tick(self) -> None:
        self.reconcile()
        now = self.clock()
        self._schedules(now)
        if now - self.last_folder >= self.folder_every_s:
            self.last_folder = now
            self._folders()
        if int(now // 60) != int((self.state.get("last_tick") or 0) // 60):
            with self.lock:  # once a minute: where a restart counts missed schedule times from
                self.state["last_tick"] = now
                self._save()

    def _catch_up(self) -> None:
        """Schedule times between the last tick of a previous run and now were missed: record them."""
        last = self.state.get("last_tick")
        now = self.clock()
        if isinstance(last, (int, float)) and last < now:
            self._missed(last, now)
        self.last_minute = now

    def _missed(self, since: float, until: float) -> None:
        """Record the schedule times strictly after `since`'s minute and before `until`'s minute."""
        schedules = [t for t in self.config.active if t.kind == "schedule"]
        if not schedules or self.paused:
            return
        start = int(since // 60 + 1) * 60
        end = int(until // 60) * 60
        start = max(start, end - MAX_CATCH_UP_MIN * 60)
        seen: set[str] = set()
        with self.lock:
            for ts in range(start, end, 60):
                minute = self.local(ts)
                key = minute.isoformat(timespec="minutes")
                if key in seen:
                    continue
                seen.add(key)
                for trigger in schedules:
                    if trigger.schedule.matches(minute):
                        self._keep(self.of(trigger.name), "missed", key)
            self._save()

    def _schedules(self, now: float) -> None:
        if self.last_minute is not None and now // 60 - self.last_minute // 60 > 1:
            self._missed(self.last_minute, now)  # the computer slept, or the engine was stuck
        self.last_minute = now
        if self.paused:
            return
        minute = self.local(now)
        key = minute.isoformat(timespec="minutes")
        for trigger in self.config.active:
            if trigger.kind != "schedule" or not trigger.schedule.matches(minute):
                continue
            with self.lock:
                entry = self.of(trigger.name)
                if entry.get("last_minute") == key:
                    continue  # fired this minute already (or the hour repeats after a clock change)
                entry["last_minute"] = key
            try:
                self.fire(trigger, {}, "schedule", record_busy=True)
            except (Busy, Refused):
                pass  # recorded: skipped, or the problem that stops it

    def _folders(self) -> None:
        for name, watcher in list(self.watchers.items()):
            trigger = self.config.triggers.get(name)
            if trigger is None:
                continue
            try:
                ready = watcher.poll()
            except OSError as exc:
                self._problem(name, f"cannot read {trigger.folder}: {exc.strerror or exc}")
                continue
            for path, fingerprint in ready:
                try:
                    run_id = self.fire(trigger, {trigger.input: str(path)}, "folder")
                except Busy:
                    break  # the file waits for the next poll
                except Refused:
                    break
                watcher.record(path, fingerprint, run_id, "started")

    # ---------------------------------------------------------------- firing
    def fire(self, trigger: Trigger, extra: dict, why: str, record_busy: bool = False) -> str:
        """Start one run of the trigger's workflow. Raises Busy while its last run has not finished, and Refused
        when it cannot run. Called on worker threads: it waits for the event loop to start the run."""
        with self.lock:
            entry = self.of(trigger.name)
            busy = trigger.name in self.starting
            last = entry.get("last_run")
            if last and not busy:
                try:
                    busy = self.manager.get_run(last)["status"] not in ("succeeded", "failed", "cancelled")
                except Exception:  # noqa: BLE001 - a run that is gone does not hold the trigger
                    busy = False
            if busy:
                if record_busy:
                    self._keep(entry, "skipped", _iso(self.clock()))
                    self._save()
                raise Busy(f"automation {trigger.name}: its last run has not finished")
            self.starting.add(trigger.name)
        try:
            source, problem = trigger.source_ok()
            doc = workflow = pack = None
            prompts: dict = {}
            if problem is None:
                pack, prompts, problem = self._pack_of(trigger)
            if problem is None:
                doc, problem, workflow = self._compile(trigger, source, extra, prompts,
                                                       pack["workflow"] if pack else None)
            loop = self.manager.loop
            if problem is None and loop is None:
                problem = "the engine is not ready"
            if problem is None:
                future = asyncio.run_coroutine_threadsafe(
                    self.manager.start(doc, workflow, {**prompts, **trigger.fixed, **extra}, "run",
                                       f"trigger:{trigger.name}", pack=pack),
                    loop)
                try:
                    run_id = future.result(timeout=60)
                except Exception as exc:  # noqa: BLE001 - the run did not start: say why
                    problem = f"the run did not start: {(getattr(exc, 'message', None) or str(exc))[:300]}"
            with self.lock:
                entry = self.of(trigger.name)
                if problem is not None:
                    entry["problem"] = problem
                    self._save()
                    raise Refused(problem)
                entry.update(last_run=run_id, last_fired=_iso(self.clock()), problem=None, last_why=why)
                entry["fired"] = int(entry.get("fired") or 0) + 1
                self._save()
            return run_id
        finally:
            with self.lock:
                self.starting.discard(trigger.name)

    def _pack_of(self, trigger: Trigger) -> tuple[dict | None, dict, str | None]:
        """For a workflow of an installed pack: (the run's pack entry, the pack's prompt inputs, None), so the run
        gets the pack's grants only (decision 0015, item 6); or a problem. (None, {}, None) for any other file."""
        from .runs import ServeError

        found = self.manager.packs.pack_of(trigger.path)
        if found is None:
            return None, {}, None
        pack_id, file = found
        wanted = trigger.entry
        if wanted is None:  # the pack's one workflow in this file
            from ..packs import PackError, workflow_entries

            try:
                installed = self.manager.packs.get(pack_id)
            except PackError as exc:
                return None, {}, str(exc)
            names = [w.get("workflow") for w in workflow_entries(installed) if w.get("file") == file] \
                if installed is not None else []
            if len(names) == 1:
                wanted = names[0]
        try:
            doc, workflow, prompts, pack = self.manager.pack_workflow(pack_id, wanted, "run")
        except ServeError as exc:
            return None, {}, exc.message
        if pack["file"] != file:
            return None, {}, f"{trigger.workflow} is not the file of pack {pack_id}'s workflow {workflow}"
        return {**pack, "workflow": workflow}, prompts, None

    def _compile(self, trigger: Trigger, source: str, extra: dict, prompts: dict | None = None,
                 workflow: str | None = None) -> tuple[dict | None, str | None, str | None]:
        from .app import compile_source, pick_workflow
        from .runs import ServeError

        doc, diagnostics = compile_source(source, self.manager.registry())
        if doc is None:
            first = next((d for d in diagnostics if d.get("severity") == "error"), diagnostics[0] if diagnostics
                         else {"message": "it has errors"})
            return None, f"{trigger.workflow} does not compile: {first.get('message')}", None
        try:
            workflow = pick_workflow(doc, workflow or trigger.entry)
        except ServeError as exc:
            return None, exc.message, None
        declared = doc["workflows"][workflow].get("inputs") or {}
        unknown = [k for k in {**trigger.fixed, **extra} if k not in declared]
        if unknown:
            return None, f"the workflow {workflow} has no input {', '.join(unknown)}", None
        missing = [k for k, v in declared.items() if v.get("required") and k not in trigger.fixed and k not in extra
                   and k not in (prompts or {})]
        if missing:
            return None, f"the workflow {workflow} needs the input {', '.join(missing)}", None
        return doc, None, workflow

    def run_now(self, name: str) -> str:
        self.reconcile()
        trigger = self.config.triggers.get(name)
        if trigger is None:
            raise KeyError(name)
        if trigger.kind in ("folder", "mail"):
            raise Refused(f"automation {name} runs for each new {'file' if trigger.kind == 'folder' else 'message'}; "
                          "it has nothing to run now")
        return self.fire(trigger, {}, "now")

    # ---------------------------------------------------------------- status
    def status(self) -> dict:
        self.reconcile()
        with self.lock:
            out = []
            for name, trigger in sorted(self.config.triggers.items()):
                entry = dict(self.of(name))
                source, problem = trigger.source_ok()
                run = None
                if entry.get("last_run"):
                    try:
                        found = self.manager.get_run(entry["last_run"])
                        run = {"id": found["run_id"] if "run_id" in found else entry["last_run"],
                               "status": found["status"]}
                    except Exception:  # noqa: BLE001
                        run = {"id": entry["last_run"], "status": "gone"}
                out.append({**trigger.to_dict(), "fired": entry.get("fired", 0), "last_fired": entry.get("last_fired"),
                            "last_run": run, "skipped": entry.get("skipped") or [],
                            "missed": entry.get("missed") or [], "problem": problem or entry.get("problem"),
                            "changed": problem is not None and "changed since" in problem,
                            "next": self.next_time(trigger) if trigger.kind == "schedule" and trigger.on else None,
                            "listening": trigger.kind != "webhook" or self.webhooks is not None})
            return {"paused": self.paused, "webhook_port": self.config.webhook_port,
                    "webhooks_listening": self.webhooks is not None, "triggers": out}

    def next_time(self, trigger: Trigger) -> str | None:
        ts = (int(self.clock() // 60) + 1) * 60
        for _ in range(60 * 24 * 366):
            minute = self.local(ts)
            if trigger.schedule.matches(minute):
                return minute.isoformat(timespec="minutes")
            ts += 60
        return None


# ---------------------------------------------------------------- webhooks


class Webhooks:
    """POST /hooks/<name> on 127.0.0.1: a Bearer token, no Origin, a JSON object of at most 64 KiB."""

    def __init__(self, automations: Automations, port: int):
        self.automations, self.port = automations, port
        hooks = self

        class Handler(BaseHTTPRequestHandler):
            server_version = "ael-hooks"
            sys_version = ""

            def answer(self, status: int, body: dict) -> None:
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                hooks.handle(self)

            def do_GET(self):
                self.answer(405, {"error": "POST a JSON object to /hooks/<name>"})

            do_PUT = do_DELETE = do_PATCH = do_GET

            def log_message(self, *a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.httpd.daemon_threads = True
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True).start()

    def handle(self, h: BaseHTTPRequestHandler) -> None:
        if h.headers.get("Origin") is not None:  # a web page: refused, whatever it sends
            return h.answer(403, {"error": "requests from web pages are refused"})
        host = (h.headers.get("Host") or "").lower()
        if host not in (f"127.0.0.1:{self.port}", f"localhost:{self.port}"):
            return h.answer(421, {"error": "wrong Host"})
        parts = h.path.split("?")[0].strip("/").split("/")
        if len(parts) != 2 or parts[0] != "hooks":
            return h.answer(404, {"error": "no such hook"})
        trigger = self.automations.config.triggers.get(parts[1])
        if trigger is None or trigger.kind != "webhook" or not trigger.on:
            return h.answer(404, {"error": "no such hook"})
        token = (h.headers.get("Authorization") or "").removeprefix("Bearer ").strip()
        digest = hashlib.sha256(token.encode("utf-8", "replace")).hexdigest()
        if not token or not hmac.compare_digest(digest, trigger.token_sha256 or ""):
            return h.answer(401, {"error": "a valid token is needed: Authorization: Bearer <token>"})
        try:
            length = int(h.headers.get("Content-Length") or 0)
        except ValueError:
            return h.answer(400, {"error": "bad Content-Length"})
        if length > MAX_BODY:
            return h.answer(413, {"error": f"the body is over {MAX_BODY} bytes"})
        raw = h.rfile.read(length) if length else b""
        try:
            body = json.loads(raw) if raw.strip() else {}
        except ValueError:
            return h.answer(400, {"error": "the body must be a JSON object"})
        if not isinstance(body, dict):
            return h.answer(400, {"error": "the body must be a JSON object"})
        fixed = [k for k in body if k in trigger.fixed]
        if fixed:
            return h.answer(422, {"error": f"{', '.join(fixed)} is fixed by the automation"})
        if self.automations.paused:
            return h.answer(503, {"error": "automations are paused"})
        try:
            run_id = self.automations.fire(trigger, body, "webhook", record_busy=True)
        except Busy:
            return h.answer(429, {"error": "the automation's last run has not finished"})
        except Refused as exc:
            return h.answer(409 if "changed since" in str(exc) else 422, {"error": str(exc)})
        h.answer(202, {"run_id": run_id})

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


# ---------------------------------------------------------------- mail


class MailWatch:
    """New messages in one folder of an account start runs. IMAP: IDLE, else a check every 2 minutes; Google and
    Microsoft: a check every 2 minutes."""

    def __init__(self, automations: Automations, trigger: Trigger, account):
        self.automations, self.trigger, self.account = automations, trigger, account
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._run, name=f"ael-mail-{trigger.name}", daemon=True)

    def start(self) -> None:
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        self.thread.join(timeout=5)

    @property
    def marks(self) -> dict:
        with self.automations.lock:
            entry = self.automations.of(self.trigger.name)
            return entry.setdefault("mail", {})

    def _save_marks(self, **changes) -> None:
        with self.automations.lock:
            self.marks.update(changes)
            self.automations._save()

    def _run(self) -> None:
        while not self.stop_event.is_set():
            try:
                if self.account.kind == "imap":
                    self._imap()
                else:
                    self._cloud()
                    self.stop_event.wait(self.automations.mail_every_s)
                self.automations._problem(self.trigger.name, None)
            except Exception as exc:  # noqa: BLE001 - say what went wrong, wait, and try again
                message = getattr(exc, "message", None) or f"{type(exc).__name__}: {exc}"
                self.automations._problem(self.trigger.name, f"mail: {message[:300]}")
                self.stop_event.wait(RETRY_S)

    def _deliver(self, ids: list[str]) -> int:
        """Fire for each id in order; the count delivered (stops at the first that cannot start)."""
        done = 0
        for msg_id in ids:
            if self.stop_event.is_set() or self.automations.paused:
                break
            try:
                self.automations.fire(self.trigger, {self.trigger.input: msg_id}, "mail")
            except (Busy, Refused):
                break
            done += 1
        return done

    def _imap(self) -> None:
        from ..personal import imap

        with imap.connect(self.account) as conn:
            folder = imap.resolve(conn, self.account, self.trigger.mailbox)
            validity = imap.select(conn, folder)
            marks = dict(self.marks)
            if marks.get("validity") != validity or not isinstance(marks.get("uid"), int):
                # from now on: the messages already there are not new
                self._save_marks(validity=validity, uid=imap.next_uid(conn, folder) - 1)
            can_idle = "IDLE" in conn.capabilities
            while not self.stop_event.is_set():
                after = self.marks["uid"]
                uids = imap.newer(conn, after)
                ids = [imap.make_id(folder, validity, u) for u in uids]
                done = self._deliver(ids)
                if done:
                    self._save_marks(uid=uids[done - 1])
                if done < len(ids):
                    self.stop_event.wait(min(30.0, self.automations.mail_every_s))  # busy: try again soon
                    continue
                if can_idle:
                    changed = imap.idle(conn, self.stop_event, IDLE_S)
                    if changed is None:
                        can_idle = False
                else:
                    self.stop_event.wait(self.automations.mail_every_s)
                    conn.noop()

    def _cloud(self) -> None:
        from ..personal import cloud

        search = cloud.gmail_search if self.account.kind == "google" else cloud.graph_search
        since = date.today() - timedelta(days=2)
        found = search(self.account, self.trigger.mailbox, None, None, None, None, since, False, 50)
        ids = [m["id"] for m in reversed(found)]  # oldest first
        marks = dict(self.marks)
        seen = marks.get("seen")
        if not isinstance(seen, list):
            self._save_marks(seen=ids[-500:])  # from now on
            return
        new = [i for i in ids if i not in set(seen)]
        done = self._deliver(new)
        if done:
            self._save_marks(seen=(seen + new[:done])[-500:])


def webhook_token() -> tuple[str, str]:
    """A new webhook token and its SHA-256, for the policy (the app makes these; tests and the CLI too)."""
    token = os.urandom(32).hex()
    return token, hashlib.sha256(token.encode()).hexdigest()
