"""Every connector operation, bound through its contract's binding (ael.connectors)."""
from __future__ import annotations

from ...connectors import call as connector_call
from ...connectors.spec import ACCOUNT_INPUT, services
from ...runtime.errors import CapabilityError, PermissionDenied

# A folder an operation reads (convert = "folder", a deploy's files): where the task may read, as a folder given for
# code or one granted to read. Checked here, at the call, as every resource a capability touches.
FOLDER_SCOPES = ("workspace.read", "filesystem.read")


def _folders(op, args: dict, ctx) -> dict:
    out = dict(args)
    for p in op.params:
        if p.convert != "folder" or args.get(p.name) is None:
            continue
        path = ctx.resolve(str(args[p.name]))
        if not any(ctx.allowed(scope, path) for scope in FOLDER_SCOPES):
            raise PermissionDenied(f"{ctx.capability} reads the folder {path}, which the task may not read "
                                   f"(it needs {' or '.join(FOLDER_SCOPES)} on it)")
        out[p.name] = connector_call.folder_files(path)
    return out


def _bound(args: dict, ctx):
    binding = (ctx.contract.get("binding") or {}).get("connector") or {}
    svc = services().get(binding.get("service", ""))
    op = svc.operation(binding.get("operation", "")) if svc else None
    if svc is None or op is None:
        raise CapabilityError(f"{ctx.capability} is not an operation of a shipped connector", type="InternalError",
                              retryable=False)
    policy = getattr(ctx, "policy", None)
    if policy is None:
        raise CapabilityError(f"{ctx.capability} needs the policy's connected accounts", type="ConnectorNotReady",
                              retryable=False)
    named = args.get(ACCOUNT_INPUT)
    account = connector_call.pick_account(svc, getattr(policy, "connectors", {}) or {}, named)
    if named is None:  # the engine checked the scope only; the account found must be granted too
        ctx.require(svc.scope, account.name)
    missing = account.missing()
    if missing:
        raise connector_call.not_ready(f"the {svc.title} account {account.name} is missing "
                                       f"{', '.join(missing)}: complete it in Settings → Connectors")
    return svc, op, account, policy


def call(args: dict, ctx):
    svc, op, account, policy = _bound(args, ctx)
    args = _folders(op, args, ctx)
    return connector_call.call(svc, op, account, args, policy, ctx.log,
                               idempotency_key=getattr(ctx, "idempotency_key", "") or "")


def call_preview(args: dict, ctx) -> dict:
    """The request an operation that asks would send, for its approval card (no credentials in it)."""
    svc, op, account, _policy = _bound(args, ctx)
    return connector_call.preview(svc, op, account, _folders(op, args, ctx))
