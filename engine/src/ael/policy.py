"""The trusted runtime policy (`ael.toml`).

The policy is written by the person who runs AEL, never by a workflow. It sets
the most any workflow may be granted, which effects need approval, and limits.
Without a policy file nothing that needs a permission scope can run.

    [permissions]
    "filesystem.read"  = ["./data", "~/Documents"]
    "filesystem.write" = ["./out"]

    [approvals]
    effects      = ["irreversible", "external"]   # default
    capabilities = ["filesystem.write"]           # extra, by name

    [limits]
    max_workers    = 4
    max_iterations = 1000
    max_file_bytes = 10485760
    timeout        = "30m"

    [resources]
    gpu = 1

    [tasks]
    review = true                                 # a model reviews each block's result (decisions 0028, 0029)

    [terminal]                                    # the coding agent's commands (see ael.terminal)
    allow = ["npm test", "pytest *"]

    [workspace]                                   # written by the desktop app when the person clicks
    folders = ["~/code/site"]                     # the coding agent may work here (WORKSPACE_SCOPES)
    allow = ["npm run lint"]                      # more command rules, as in [terminal]

    [computer]                                    # computer use (see ael.computer, decision 0012)
    approve = "irreversible"                      # or "every"
    session = "30m"

    [[memory.watch]]                              # written by the desktop app (see ael.ingest)
    folder = "~/Notes"                            # `ael serve` keeps this folder indexed
    collection = "notes"                          # into this memory collection

Relative paths are relative to the directory of the policy file.

The coding agent's changes always need approval (decision D9): every
`workspace.edit` (the person sees the diff), every `git.commit`, and every
`terminal.run` whose command matches no `[terminal]` allow rule. A `[terminal]`
allow rule is the only thing that lets a command run without a click.
"""
from __future__ import annotations

import dataclasses
import os
import re
import tomllib
from dataclasses import dataclass, field
from typing import Any
from pathlib import Path

from .lexer import T, tokenize
from .permissions import PermissionSet
from .types import EFFECTS

DEFAULT_APPROVAL_EFFECTS = ("irreversible", "external")
# D9: the coding agent's changes are approved one by one, whatever [approvals] says (in a project the task
# created, its writes go in without a click and each command shows them instead: ael.code.rule, decision 0023).
CODE_WRITES = frozenset({"workspace.edit", "code.edit", "code.create", "code.move", "code.delete",
                         "code.rename_symbol"})
ALWAYS_APPROVED = CODE_WRITES | {"code.new_project", "git.commit", "git.push", "mail.send", "linkedin.post",
                                 "computer.clipboard_read", "computer.clipboard_write", "document.delete"}
COMMANDS = "terminal.run"
# Commands under D9: each approved unless one of the person's allow rules covers the command line it runs.
COMMAND_CAPABILITIES = frozenset({COMMANDS, "process.start", "code.test", "code.format", "code.install"})
# Why the person is asked (the approval request's `reason`), in their words.
_COMMAND = "The coding agent's commands wait for your approval unless one of your allow rules covers them."
_CHANGE = "The coding agent's changes to files always wait for your approval."
D9_REASONS = {
    **{name: _CHANGE for name in CODE_WRITES},
    "code.new_project": "Creating a project waits for your approval. Then the task's writes in it go in without a "
                        "click, and each command that would run them waits for you, with every change since the "
                        "last command you approved.",
    "git.commit": "The coding agent's commits always wait for your approval.",
    "git.push": "Every push to a remote waits for your approval.",
    **{name: _COMMAND for name in COMMAND_CAPABILITIES},
    "mail.send": "Every email AEL sends waits for your approval.",  # decision 0013, item 6
    "linkedin.post": "Every LinkedIn post waits for your approval.",  # decision 0015, item 10
    # decision 0024: what is copied can be a secret from another app, and a write replaces what you copied
    "computer.clipboard_read": "Every read of your clipboard waits for your approval: it may hold something you "
                               "copied from another app.",
    "computer.clipboard_write": "Every write to your clipboard waits for your approval: it replaces what you "
                                "copied.",
    # decision 0025, item 3: a task's edits can be undone from the document's history; a delete cannot
    "document.delete": "Deleting a document always waits for your approval: it cannot be undone.",
}
NEW_PROJECT_COMMAND = ("This task wrote to a project it created without asking you each time. This command could "
                       "run those changes, so it waits for your approval: every change since the last command you "
                       "approved is below.")
# What a [workspace] folder grants: the coding agent's scopes, each change still approved (above).
WORKSPACE_SCOPES = ("workspace.read", "workspace.write", "terminal.run", "git.commit")
POLICY_FILE = "ael.toml"
LIMIT_KEYS = {"max_workers", "max_iterations", "max_file_bytes", "timeout"}


class PolicyError(Exception):
    pass


@dataclass
class Policy:
    permissions: PermissionSet = field(default_factory=PermissionSet)
    approval_effects: set[str] = field(default_factory=lambda: set(DEFAULT_APPROVAL_EFFECTS))
    approval_capabilities: set[str] = field(default_factory=set)
    max_workers: int = 4
    max_iterations: int = 1000
    max_file_bytes: int = 10 * 1024 * 1024
    timeout_ms: int | None = None
    resources: dict[str, int] = field(default_factory=lambda: {"gpu": 1})
    source: str | None = None
    models: Any = None  # ael.models.ModelConfig, from [models]; None: no model can be called
    sandbox: Any = None  # ael.sandbox.SandboxConfig (defaults unless [sandbox] changes them)
    web: Any = None  # ael.web.WebConfig (defaults unless [web] changes them)
    mcp: Any = None  # ael.mcp.MCPConfig: the MCP servers from [mcp.servers.*]
    browser: Any = None  # ael.browser.BrowserConfig (defaults unless [browser] changes them)
    terminal: Any = None  # ael.terminal.TerminalConfig: allow rules and containers for terminal.run
    workspace_folders: list[str] = field(default_factory=list)  # [workspace] folders, as written
    workspace_allow: list[str] = field(default_factory=list)  # [workspace] command rules, as written
    base: str | None = None  # the policy file's directory (where `.ael/mcp` manifests live)
    memory: Any = None  # ael.ingest.MemoryConfig: the watched folders from [[memory.watch]]
    computer: Any = None  # ael.computer.ComputerConfig (defaults unless [computer] changes them)
    accounts: dict = field(default_factory=dict)  # ael.personal.accounts.Account by name, from [accounts.*]
    mail: Any = None  # ael.personal.accounts.MailConfig (defaults unless [mail] changes them)
    keys: dict = field(default_factory=dict)  # ael.keys.ApiKey by name, from [keys.*]: where API keys may go
    triggers: Any = None  # ael.triggers.TriggersConfig: [[triggers]] and [webhooks]
    linkedin: Any = None  # ael.linkedin.LinkedInConfig from [linkedin], written when the person signs in; None: not
    packs: dict = field(default_factory=dict)  # PackGrant by pack id, from [packs.<id>] (decision 0015, item 2)
    connectors: dict = field(default_factory=dict)  # ael.connectors.accounts.Account by name, from [connectors.*]
    # [tasks] review: a loop agent's finish is reviewed by the review role's model before it is accepted (decision
    # 0028); false keeps only the mechanical checks, for a machine where each review takes too long (decision 0029)
    task_review: bool = True

    def __post_init__(self) -> None:
        from .sandbox import SandboxConfig
        from .web import WebConfig

        if self.sandbox is None:
            self.sandbox = SandboxConfig()
        if self.web is None:
            self.web = WebConfig()
        if self.mcp is None:
            from .mcp import MCPConfig

            self.mcp = MCPConfig()
        if self.browser is None:
            from .browser import BrowserConfig

            self.browser = BrowserConfig()
        if self.terminal is None:
            from .terminal import TerminalConfig

            self.terminal = TerminalConfig()
        if self.mail is None:
            from .personal.accounts import MailConfig

            self.mail = MailConfig()
        if self.triggers is None:
            from .triggers import TriggersConfig

            self.triggers = TriggersConfig()
        if self.memory is None:
            from .ingest import MemoryConfig

            self.memory = MemoryConfig()
        if self.computer is None:
            from .computer import ComputerConfig

            self.computer = ComputerConfig()

    @classmethod
    def deny_all(cls) -> "Policy":
        return cls(source=None)

    @classmethod
    def permissive(cls, scopes, approvals: bool = False) -> "Policy":
        """Grant every scope on everything, no approvals. For tests and mock runs only."""
        return cls(PermissionSet.everything(scopes), set(DEFAULT_APPROVAL_EFFECTS) if approvals else set(),
                   source="<permissive>")

    @classmethod
    def load(cls, path: str | Path) -> "Policy":
        path = Path(path)
        try:
            data = tomllib.loads(path.read_text(encoding="utf-8"))
        except OSError as exc:
            raise PolicyError(f"{path}: cannot read: {exc.strerror}") from None
        except tomllib.TOMLDecodeError as exc:
            raise PolicyError(f"{path}: invalid TOML: {exc}") from None
        return cls.from_dict(data, base=str(path.resolve().parent), source=str(path))

    @classmethod
    def find(cls, directory: str | Path = ".") -> "Policy":
        """`ael.toml` in `directory` (parents are deliberately not searched); deny-all when there is none."""
        candidate = Path(directory) / POLICY_FILE
        return cls.load(candidate) if candidate.is_file() else cls.deny_all()

    @classmethod
    def from_dict(cls, data: dict, base: str, source: str | None = None) -> "Policy":
        """The policy in `data` (a parsed ael.toml). Raises PolicyError for anything it cannot use, a value of
        the wrong type in a hand-written section included (tests/test_fuzz.py found `approvals = false`
        crashing with a TypeError)."""
        try:
            return cls._from_dict(data, base, source)
        except PolicyError:
            raise
        except (TypeError, AttributeError, KeyError, ValueError) as exc:
            raise PolicyError(f"{source or 'policy'}: a value has the wrong type or form ({exc})") from None

    @classmethod
    def _from_dict(cls, data: dict, base: str, source: str | None = None) -> "Policy":
        where = source or "policy"
        if not isinstance(data, dict):
            raise PolicyError(f"{where}: the policy must be a TOML table")
        unknown = set(data) - {"permissions", "approvals", "limits", "resources", "models", "sandbox", "web", "mcp",
                               "browser", "terminal", "workspace", "memory", "computer", "accounts", "mail", "keys",
                               "triggers", "webhooks", "linkedin", "packs", "connectors", "tasks"}
        if unknown:
            raise PolicyError(f"{where}: unknown sections {', '.join(sorted(unknown))}")
        raw = data.get("permissions", {})
        if not isinstance(raw, dict):
            raise PolicyError(f"{where}: [permissions] must map scopes to lists")
        for scope, values in raw.items():
            if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
                raise PolicyError(f"{where}: permissions.{scope} must be a list of strings")
        folders, extra_rules = _workspace_section(data.get("workspace"), where)
        if folders:
            raw = {k: list(v) for k, v in raw.items()}
            for scope in WORKSPACE_SCOPES:
                raw[scope] = raw.get(scope, []) + folders
        policy = cls(PermissionSet.from_values(raw, base), source=source, base=base)
        policy.workspace_folders, policy.workspace_allow = folders, extra_rules

        approvals = data.get("approvals", {})
        if not isinstance(approvals, dict):
            raise PolicyError(f"{where}: [approvals] must be a table with effects and capabilities")
        unknown = set(approvals) - {"effects", "capabilities"}
        if unknown:
            raise PolicyError(f"{where}: unknown [approvals] keys {', '.join(sorted(unknown))}")
        if "effects" in approvals:
            effects = approvals["effects"]
            if not isinstance(effects, list) or [e for e in effects if not isinstance(e, str) or e not in EFFECTS]:
                raise PolicyError(f"{where}: approvals.effects must be a list of {', '.join(EFFECTS)}")
            policy.approval_effects = set(effects)
        capabilities = approvals.get("capabilities", [])
        if not isinstance(capabilities, list) or not all(isinstance(c, str) for c in capabilities):
            raise PolicyError(f"{where}: approvals.capabilities must be a list of capability names")
        policy.approval_capabilities = set(capabilities)

        limits = data.get("limits", {})
        unknown = set(limits) - LIMIT_KEYS
        if unknown:
            raise PolicyError(f"{where}: unknown [limits] keys {', '.join(sorted(unknown))}")
        for key in ("max_workers", "max_iterations", "max_file_bytes"):
            if key in limits:
                value = limits[key]
                if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                    raise PolicyError(f"{where}: limits.{key} must be a positive whole number")
                setattr(policy, key, value)
        if "timeout" in limits:
            policy.timeout_ms = _duration(limits["timeout"], where)
        tasks = data.get("tasks", {})
        if not isinstance(tasks, dict) or set(tasks) - {"review"}:
            raise PolicyError(f"{where}: [tasks] takes only review = true or false")
        if not isinstance(tasks.get("review", True), bool):
            raise PolicyError(f"{where}: tasks.review must be true or false")
        policy.task_review = tasks.get("review", True)

        def section_duration(text, key):
            return _duration(text, where, key)

        from .sandbox import SandboxConfig
        from .web import WebConfig

        try:
            if "sandbox" in data:
                policy.sandbox = SandboxConfig.from_dict(data["sandbox"], where, section_duration)
            if "web" in data:
                policy.web = WebConfig.from_dict(data["web"], where, section_duration)
            if "browser" in data:
                from .browser import BrowserConfig

                policy.browser = BrowserConfig.from_dict(data["browser"], where, section_duration)
            if "mcp" in data:
                from .mcp import MCPConfig

                policy.mcp = MCPConfig.from_dict(data["mcp"], where, base, section_duration)
            if "memory" in data:
                from .ingest import MemoryConfig

                policy.memory = MemoryConfig.from_dict(data["memory"], where, base)
            if "computer" in data:
                from .computer import ComputerConfig

                policy.computer = ComputerConfig.from_dict(data["computer"], where, section_duration)
            if "accounts" in data:
                from .personal.accounts import parse_accounts

                policy.accounts = parse_accounts(data["accounts"], where, base)
            if "mail" in data:
                from .personal.accounts import MailConfig

                policy.mail = MailConfig.from_dict(data["mail"], where)
            if "keys" in data:
                from .keys import parse_keys

                policy.keys = parse_keys(data["keys"], where)
            if "connectors" in data:
                from .connectors.accounts import parse_accounts

                policy.connectors = parse_accounts(data["connectors"], where)
            if policy.mcp is not None:
                policy.mcp.check_keys(policy.keys, where)
            if "linkedin" in data:
                from .linkedin import LinkedInConfig

                policy.linkedin = LinkedInConfig.from_dict(data["linkedin"], where)
            if "packs" in data:
                policy.packs = parse_packs(data["packs"], where, base)
            if "triggers" in data or "webhooks" in data:
                from .triggers import parse_triggers

                policy.triggers = parse_triggers(data.get("triggers"), data.get("webhooks"), where, base,
                                                 policy.accounts)
            if "terminal" in data or extra_rules:
                from .terminal import TerminalConfig

                section = dict(data.get("terminal") or {})
                section["allow"] = list(section.get("allow", [])) + extra_rules \
                    if isinstance(section.get("allow", []), list) else section.get("allow")
                policy.terminal = TerminalConfig.from_dict(section, where, base)
        except ValueError as exc:
            raise PolicyError(str(exc)) from None

        resources = data.get("resources", {})
        for name, count in resources.items():
            if not isinstance(count, int) or isinstance(count, bool) or count < 1:
                raise PolicyError(f"{where}: resources.{name} must be a positive whole number")
        policy.resources = {"gpu": 1, **resources}

        if "models" in data:
            from .models.config import ModelConfig, ModelConfigError

            def duration(text, at):
                try:
                    return _duration(text, at)
                except PolicyError:
                    return None

            try:
                policy.models = ModelConfig.from_dict(data["models"], where, duration)
            except ModelConfigError as exc:
                raise PolicyError(str(exc)) from None
        return policy

    def for_pack(self, pack: str) -> "Policy":
        """The policy a pack's workflow runs under: this one, with only the pack's own grants (decision 0015, item 6).
        Approvals, limits, models, accounts and keys are the same. Raises PolicyError when the pack is not granted."""
        grant = self.packs.get(pack)
        if grant is None:
            raise PolicyError(f"pack {pack} is not granted: grant what it asks for on the Packs screen")
        return dataclasses.replace(self, permissions=grant.permissions, workspace_folders=[], workspace_allow=[])

    def needs_approval(self, capability: str, effect: str, args: dict | None = None) -> bool:
        """Whether a call waits for the person. For a command, `args["command"]` is the command line it runs
        (for code.test and the like, the one its preview worked out)."""
        if capability in COMMAND_CAPABILITIES:  # D9: a command runs without a click only under the person's rules
            if args is not None and args.get("keys"):  # and never when it gets a saved key (decision 0026, item 4)
                return True
            return args is None or self.terminal.allows(args.get("command")) is None
        if capability in ALWAYS_APPROVED:
            return True
        from .connectors import outbound_mail

        if capability in outbound_mail():  # a connector that sends email: as mail.send, every send asks
            return True
        return effect in self.approval_effects or capability in self.approval_capabilities

    def approval_reason(self, capability: str) -> str | None:
        """Why a call that needs approval is asked about, when it is not just [approvals] (D9)."""
        return D9_REASONS.get(capability)

    def describe(self) -> str:
        lines = [f"policy: {self.source or 'none (nothing that needs a permission can run)'}"]
        for scope, values in self.permissions.to_dict().items():
            lines.append(f"  {scope}: {', '.join(values)}")
        lines.append(f"  approval required for effects: {', '.join(sorted(self.approval_effects)) or 'none'}")
        if self.approval_capabilities:
            lines.append(f"  approval required for: {', '.join(sorted(self.approval_capabilities))}")
        if self.workspace_folders:
            lines.append(f"  the coding agent may work in: {', '.join(self.workspace_folders)}")
        if any(self.permissions.has(s) for s in ("workspace.write", "terminal.run", "git.commit")):
            lines.append("  the coding agent's edits, commits and commands need approval, each one")
        lines.extend(self.terminal.describe())
        for w in self.memory.watches:
            lines.append(f"  memory: {w.written} is watched into the collection {w.collection}")
        if self.models is None:
            lines.append("  models: none configured (llm.* and data.extract cannot run)")
        else:
            lines.append("  model roles:")
            lines.extend(f"    {line}" for line in self.models.describe())
        if self.permissions.has("code.python"):
            lines.append(f"  {self.sandbox.describe()}")
        if self.permissions.has("web.fetch") or self.permissions.has("web.browse"):
            lines.append(f"  {self.web.describe()}")
        if self.permissions.has("web.search"):
            search = self.web.search
            lines.append(f"  {search.describe()}" if search is not None else
                         "  web.search: no provider ([web.search] is not set), so searches fail")
        lines.extend(f"  {line}" for line in self.mcp.describe())
        if self.permissions.has("computer.control"):
            lines.extend(f"  {line}" for line in self.computer.describe())
        lines.extend(f"  {a.describe()}" for _, a in sorted(self.accounts.items()))
        if self.permissions.has("mail.send"):
            lines.append(f"  {self.mail.describe()}")
        lines.extend(f"  {line}" for line in self.triggers.describe())
        for name, key in sorted(self.keys.items()):
            lines.append(f"  key {name}: sent in {key.header} to {', '.join(key.urls)} (from ${key.env})"
                         + (f"; a command you approve may get it as ${key.command_env}" if key.command_env else ""))
        for name, account in sorted((self.connectors or {}).items()):
            svc = account.spec
            granted = "granted" if self.permissions.has(svc.scope) else f"not granted ({svc.scope})"
            lines.append(f"  connector {name}: a {svc.title} account, {granted}")
        if self.linkedin is not None:
            lines.append(f"  {self.linkedin.describe()}")
        for name, grant in sorted(self.packs.items()):
            given = "; ".join(f"{scope}: {', '.join(values)}" for scope, values in grant.permissions.to_dict().items())
            lines.append(f"  pack {name} {grant.version}: {given or 'nothing granted'} (its workflows only)")
        return "\n".join(lines)


PACK_ID = re.compile(r"[a-z][a-z0-9_]{0,63}")
PACK_KEYS = {"version", "sha256", "permissions"}


@dataclass(frozen=True)
class PackGrant:
    """What the person granted one installed pack: `[packs.<id>]` with the version and manifest hash they saw."""
    id: str
    version: str
    sha256: str
    permissions: PermissionSet
    written: dict  # the grants as written, for the app


def parse_packs(data: Any, where: str, base: str) -> dict[str, PackGrant]:
    if not isinstance(data, dict):
        raise PolicyError(f"{where}: [packs] must hold one table per pack")
    out: dict[str, PackGrant] = {}
    for pack, table in data.items():
        at = f"{where}: packs.{pack}"
        if not PACK_ID.fullmatch(str(pack)):
            raise PolicyError(f"{at}: a pack id is lower-case letters, digits and _, starting with a letter")
        if not isinstance(table, dict):
            raise PolicyError(f"{at} must be a table")
        unknown = set(table) - PACK_KEYS
        if unknown:
            raise PolicyError(f"{at}: unknown keys {', '.join(sorted(unknown))}")
        version, digest = table.get("version"), table.get("sha256")
        if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
            raise PolicyError(f"{at}.version must be the pack's version, such as 1.0.0")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise PolicyError(f"{at}.sha256 must be the SHA-256 of the pack's manifest.json")
        raw = table.get("permissions", {})
        if not isinstance(raw, dict):
            raise PolicyError(f"{at}.permissions must map scopes to lists")
        for scope, values in raw.items():
            if not isinstance(values, list) or not all(isinstance(v, str) for v in values):
                raise PolicyError(f"{at}.permissions.{scope} must be a list of strings")
        written = {k: list(v) for k, v in raw.items()}
        out[pack] = PackGrant(pack, version, digest, PermissionSet.from_values(written, base), written)
    return out


def _workspace_section(data: Any, where: str) -> tuple[list[str], list[str]]:
    """[workspace]: the folders the coding agent may work in, and command rules (both as written)."""
    if data is None:
        return [], []
    if not isinstance(data, dict):
        raise PolicyError(f"{where}: [workspace] must be a table")
    unknown = set(data) - {"folders", "allow"}
    if unknown:
        raise PolicyError(f"{where}: unknown [workspace] keys {', '.join(sorted(unknown))}")
    out = []
    for key in ("folders", "allow"):
        values = data.get(key, [])
        if not isinstance(values, list) or not all(isinstance(v, str) and v.strip() for v in values):
            raise PolicyError(f"{where}: workspace.{key} must be a list of strings")
        out.append(list(values))
    for folder in out[0]:
        if folder.strip() in ("/", "~", "*") or (len(folder) <= 3 and folder.endswith((":\\", ":/"))):
            raise PolicyError(f"{where}: workspace.folders may not grant a whole disk or home folder ({folder!r})")
    return out[0], out[1]


def _duration(text, where: str, key: str = "limits.timeout") -> int:
    try:
        toks = tokenize(str(text))
    except Exception:
        toks = []
    if len(toks) != 2 or toks[0].kind is not T.DURATION:
        raise PolicyError(f"{where}: {key} must be a duration such as \"30s\"")
    return int(toks[0].value)


def default_workdir() -> str:
    return os.getcwd()
