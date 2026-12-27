"""Asking a running run to pause: it stops starting new steps, loop agents stop at their next turn, and the
run ends as `waiting` (error type Paused). Resuming it continues from its checkpoints."""
from __future__ import annotations

import threading


class Control:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pause: set[str] = set()

    def pause(self, run_id: str) -> None:
        with self._lock:
            self._pause.add(run_id)

    def clear(self, run_id: str) -> None:
        with self._lock:
            self._pause.discard(run_id)

    def paused(self, run_id: str) -> bool:
        with self._lock:
            return run_id in self._pause
