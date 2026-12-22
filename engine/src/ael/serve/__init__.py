"""`ael serve`: the engine as a local HTTP service for the desktop app (optional extra `ael[serve]`).

The standard-library core does not import this package. It needs Starlette and uvicorn:
    pip install 'ael[serve]'
See docs/SERVE.md.
"""
from __future__ import annotations

try:
    import starlette  # noqa: F401
    import uvicorn  # noqa: F401
except ImportError as exc:  # pragma: no cover - depends on the installed extras
    raise ImportError("`ael serve` needs the serve extra: pip install 'ael[serve]'") from exc

from .app import build_app
from .profile import Profile, ProfileError
from .security import Tokens, TokenError

__all__ = ["build_app", "Profile", "ProfileError", "Tokens", "TokenError"]
