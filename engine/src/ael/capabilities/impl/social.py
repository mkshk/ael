"""linkedin.post: a post on the person's own LinkedIn profile (ael.linkedin, decision 0015)."""
from __future__ import annotations

from ... import linkedin
from ...personal import tokens


def post(args: dict, ctx) -> dict:
    policy = ctx.policy
    result = linkedin.post(args["text"], args.get("visibility"), getattr(policy, "linkedin", None),
                           tokens.app_accounts())
    ctx.log("posted to LinkedIn", id=result["id"])
    return result
