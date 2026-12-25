"""Work the desktop app does for the engine: a job stream the app follows, and its answers.

`ael serve` cannot render pages or act on the screen itself; under the desktop app, the app can. A hub
(`AppJobs`) holds the app's connection: the app follows `GET /v1/<name>/jobs`, a server-sent event stream with
one `job` event per piece of work, and answers each job with `POST /v1/<name>/jobs/{id}`. A capability call, on
a worker thread, submits a job and waits for its answer.

One app connection at a time: a newer one replaces the older, and takes over the jobs it had not delivered.
Jobs the older connection had delivered fail (the app may not have finished them). When the engine stops,
`close()` ends the stream at once, so the server need not wait it out.

Used by `browser.fetch` (ael.browser.AppRenderer, decision 0011), computer use (ael.computer, decision 0012),
account tokens (ael.personal.tokens) and the desktop's notifications and PDFs (ael.desktop, decision 0015).
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import json
import secrets
import threading
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

if TYPE_CHECKING:  # the runtime imports this module (through ael.computer): import its errors when used
    from .runtime.errors import CapabilityError

HEARTBEAT_S = 15.0


def _error(message: str, kind: str) -> "CapabilityError":
    from .runtime.errors import CapabilityError

    return CapabilityError(message, type=kind, retryable=True)


@dataclass
class Job:
    id: str
    public: dict  # what the app receives
    future: concurrent.futures.Future = field(default_factory=concurrent.futures.Future)

    def fail(self, message: str) -> None:
        if not self.future.done():
            self.future.set_result({"error": {"code": "gone", "message": message}})


class AppJobs:
    """The app's connection for one kind of work. `what` names the app's side in messages ("the app's
    browser"); `unavailable` is the error type a call gets when the app is not there."""

    what = "the app"
    unavailable = "AppUnavailable"
    capability = "this capability"

    def __init__(self, expected: bool = False, attach_wait_s: float = 15.0):
        self.expected = expected  # the app said it would connect: wait for it
        self.attach_wait_s = attach_wait_s
        self.lock = threading.Lock()
        self.connected = threading.Condition(self.lock)
        self.loop: asyncio.AbstractEventLoop | None = None
        self.queue: asyncio.Queue | None = None  # the current connection's jobs
        self.jobs: dict[str, Job] = {}
        self.closing = False  # the engine is stopping

    @property
    def attached(self) -> bool:
        with self.lock:
            return self.queue is not None

    @property
    def active(self) -> bool:
        """Whether work goes to the app: it is connected, or said it would be."""
        return self.expected or self.attached

    async def follow(self):
        """The job stream of one app connection (text/event-stream chunks)."""
        queue: asyncio.Queue = asyncio.Queue()
        with self.lock:
            if self.closing:
                return
            self.loop = asyncio.get_running_loop()
            old, self.queue = self.queue, queue
            self.connected.notify_all()
        if old is not None:
            old.put_nowait(None)  # ends the older stream; it hands its waiting jobs to this one
        delivered: list[Job] = []
        try:
            yield ": connected\n\n"
            while True:
                try:
                    job = await asyncio.wait_for(queue.get(), HEARTBEAT_S)
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
                    continue
                if job is None:
                    return
                delivered.append(job)
                yield f"event: job\ndata: {json.dumps(job.public)}\n\n"
        finally:
            waiting = []
            while not queue.empty():
                item = queue.get_nowait()
                if item is not None:
                    waiting.append(item)
            with self.lock:
                if self.queue is queue:
                    self.queue = None
                current = self.queue
            for job in delivered:
                job.fail(f"{self.what} went away before it answered")
            for job in waiting:
                if current is not None:
                    current.put_nowait(job)
                else:
                    job.fail(f"{self.what} went away before it took the job")

    def close(self) -> None:
        """The engine is stopping: end the app's job stream now, so the server need not wait it out. (uvicorn
        waits up to 5 s for open responses before it stops, and the app's stream never ends by itself.)"""
        with self.lock:
            self.closing = True
            loop, queue = self.loop, self.queue
            self.connected.notify_all()
        if loop is not None and queue is not None:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, None)
            except RuntimeError:  # the loop has closed already
                pass

    def _enqueue(self, job: Job) -> None:  # on the event loop
        with self.lock:
            queue = self.queue
        if queue is None:
            job.fail(f"{self.what} is not connected")
        else:
            queue.put_nowait(job)

    def stopping(self) -> CapabilityError:
        return _error(f"{self.capability}: the engine is stopping", self.unavailable)

    def submit(self, public: dict, timeout_s: float, on_timeout: CapabilityError) -> dict:
        """Sends one job (from a worker thread) and waits for the app's answer, unchecked. `public` gets the
        job's `id`. A job the app does not take or answer gives `{"error": {"code": "gone", ...}}`."""
        with self.lock:
            if self.queue is None and self.expected:
                self.connected.wait_for(lambda: self.queue is not None or self.closing, self.attach_wait_s)
            if self.closing:
                raise self.stopping()
            if self.queue is None or self.loop is None:
                raise _error(f"{self.capability}: {self.what} is not connected; try again when the app has started",
                             self.unavailable)
            job = Job(secrets.token_urlsafe(16), {})
            job.public = {"id": job.id, **public}
            self.jobs[job.id] = job
            loop = self.loop
        try:
            loop.call_soon_threadsafe(self._enqueue, job)
            return job.future.result(timeout=timeout_s)
        except concurrent.futures.TimeoutError:
            raise on_timeout from None
        except RuntimeError:  # the event loop has closed: the engine is stopping
            raise self.stopping() from None
        finally:
            with self.lock:
                self.jobs.pop(job.id, None)

    def post(self, public: dict) -> None:
        """Sends a job without waiting for an answer (a notice, such as "the session ended"). Dropped when the
        app is not connected."""
        with self.lock:
            loop, queue = self.loop, self.queue
        if loop is None or queue is None:
            return
        job = Job(secrets.token_urlsafe(16), {})
        job.public = {"id": job.id, **public}
        try:
            loop.call_soon_threadsafe(self._enqueue, job)
        except RuntimeError:
            pass

    def complete(self, job_id: str, result: dict) -> bool:
        with self.lock:
            job = self.jobs.get(job_id)
        if job is None:
            return False
        if not job.future.done():
            job.future.set_result(result)
        return True
