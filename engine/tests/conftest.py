import pytest


@pytest.fixture(autouse=True)
def _run_store(tmp_path, monkeypatch):
    """`ael run` stores runs by default: keep them out of the working tree."""
    monkeypatch.setenv("AEL_STORE", str(tmp_path / "ael-runs.sqlite3"))


@pytest.fixture(autouse=True)
def _no_model_retry_waits(monkeypatch):
    """A model call a fake server failed is sent again at once, not after seconds."""
    from ael.runtime import agent

    monkeypatch.setattr(agent, "MODEL_RETRY_WAITS", (0.0, 0.0))
