"""human.*: the person in the loop. The runtime answers these calls itself (ael.person): it asks the person
and waits. This implementation only runs if something calls the function directly."""
from __future__ import annotations

from ...runtime.errors import CapabilityError


def answered_by_the_person(args, ctx):
    raise CapabilityError(f"{ctx.capability} is answered by the person, and only the runtime may ask them",
                          type="InternalError", retryable=False)
