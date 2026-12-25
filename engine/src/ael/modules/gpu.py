"""One large model at a time on the GPU (desktop plan, section 9 and M8).

A media job that runs on the GPU (an NVIDIA or Apple variant of a module) holds the GPU alone:
- it waits until no other media job and no model call is running in this engine;
- then it asks the local Ollama servers the policy names to unload every model (`keep_alive: 0`), so their
  weights leave the GPU before the media model loads;
- model calls that start meanwhile wait for it to finish.

A model call (`llm.*`, an agent's turn, anything that declares the `gpu` resource) shares the GPU with other
model calls, as Ollama does, but not with a media job: before it starts, a ComfyUI server that still holds a
model is asked to free its memory.

The arbiter is per process. The engine's per-run `gpu` semaphore still limits each run; this adds the
coordination across runs. Model calls outside runs (the planner's drafts) do not wait. Only loopback model
servers are asked to unload: the engine never contacts a remote server for this.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import threading
import urllib.request
from typing import Any, Callable

POLL_S = 0.2
MEDIA_CAPABILITIES = frozenset({"media.transcribe", "media.speak", "image.generate", "video.from_image",
                                "video.from_text"})


class Arbiter:
    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._media = False
        self._media_waiting = 0
        self._calls = 0
        self.free_hooks: list[Callable[[], None]] = []  # run before a model call when no media job holds the GPU

    @property
    def busy(self) -> dict:
        with self._cond:
            return {"media": self._media, "media_waiting": self._media_waiting, "calls": self._calls}

    def _try_media(self) -> bool:
        with self._cond:
            if self._media or self._calls:
                return False
            self._media = True
            return True

    def _try_call(self) -> bool:
        with self._cond:
            if self._media or self._media_waiting:  # a waiting media job goes first: no starvation by calls
                return False
            self._calls += 1
            return True

    @contextlib.asynccontextmanager
    async def media(self, unload: Callable[[], Any] | None = None, on_wait: Callable[[], None] | None = None):
        with self._cond:
            self._media_waiting += 1
        told = False
        try:
            while not self._try_media():
                if not told and on_wait is not None:
                    on_wait()
                    told = True
                await asyncio.sleep(POLL_S)
        finally:
            with self._cond:
                self._media_waiting -= 1
        try:
            if unload is not None:
                await asyncio.to_thread(unload)
            yield
        finally:
            with self._cond:
                self._media = False

    @contextlib.asynccontextmanager
    async def call(self):
        while not self._try_call():
            await asyncio.sleep(POLL_S)
        try:
            for hook in list(self.free_hooks):
                try:
                    await asyncio.to_thread(hook)
                except Exception:  # freeing memory is a courtesy: a failure must not fail the call
                    pass
            yield
        finally:
            with self._cond:
                self._calls -= 1


ARBITER = Arbiter()


def ollama_urls(models: Any) -> list[str]:
    """The loopback Ollama servers the policy's model roles use."""
    if models is None:
        return []
    from ..models.config import is_local

    urls = {r.url for r in getattr(models, "roles", {}).values() if r.provider == "ollama" and is_local(r.url)}
    return sorted(urls)


def unload_ollama(urls: list[str], timeout: float = 10.0) -> list[str]:
    """Ask each server to unload every model it holds. Returns the models asked to unload."""
    asked = []
    for url in urls:
        try:
            with urllib.request.urlopen(f"{url}/api/ps", timeout=timeout) as response:
                loaded = json.loads(response.read() or b"{}").get("models") or []
        except (OSError, ValueError):
            continue  # not running, or not Ollama: nothing on the GPU from it
        for m in loaded:
            name = m.get("name") or m.get("model")
            if not isinstance(name, str):
                continue
            body = json.dumps({"model": name, "keep_alive": 0}).encode()
            request = urllib.request.Request(f"{url}/api/generate", data=body, method="POST",
                                             headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    response.read()
                asked.append(name)
            except OSError:
                pass
    return asked
