"""Installed apps, found by name for computer.open_app (decision 0024): what each OS lists as an app the person
can start, and how a name the agent gives picks one.

- Linux: the desktop entries (`.desktop` files) in the XDG data folders, as a launcher lists them. An app starts
  from its entry's Exec line, split into arguments without a shell, with the field codes (%f, %U...) left out.
- macOS: the `.app` bundles in /Applications, /System/Applications and ~/Applications; `open -b` starts one.
- Windows: the Start menu's apps (Get-StartApps); `explorer.exe shell:AppsFolder\\<AppID>` starts one.

The agent names an app; it never gives a command line. The helper starts only an app it found here.
"""
from __future__ import annotations

import os
import plistlib
import posixpath
import re
import shlex
import shutil
from dataclasses import dataclass, field

MAX_MATCHES = 10
MAX_ENTRY_BYTES = 256 * 1024
FIELD_CODE = re.compile(r"%[fFuUdDnNickvm]")
# Programs that start an app but are not its name: an app's windows are never matched by them
LAUNCHERS = {"env", "sh", "bash", "dash", "zsh", "flatpak", "snap", "gtk-launch", "gio", "xdg-open", "electron",
             "python", "python3", "java", "node", "wine", "mono", "perl", "ruby", "dbus-launch"}
MAC_DIRS = ("/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities",
            "~/Applications")
MAC_EXTRA = ("/System/Library/CoreServices/Finder.app",)


@dataclass
class App:
    id: str  # desktop file id (Linux), bundle id (macOS), AppUserModelID (Windows)
    name: str  # the name people see
    aliases: list[str] = field(default_factory=list)  # executable, window class, bundle folder: how its windows go
    generic: str | None = None  # Linux: "Text Editor", "Calculator" (several apps can share one)
    command: list[str] | None = None  # Linux: the arguments that start it
    path: str | None = None  # macOS: the bundle

    def keys(self) -> set[str]:
        return {norm(v) for v in (self.id, self.name, *self.aliases) if v}

    def as_dict(self) -> dict:
        return {"id": self.id, "name": self.name, "aliases": self.aliases[:8], "generic": self.generic}


def norm(text: str) -> str:
    return " ".join(str(text).lower().split())


def match(apps: list[App], query: str) -> list[tuple[bool, App]]:
    """The apps a name picks, best first, each with whether the name is exactly one of its names: its name,
    identifier or an alias (case and spacing aside), then names that start with it or have a word that does,
    then generic names and identifiers that contain it."""
    q = norm(query)
    if not q:
        return []
    ranked = []
    for app in apps:
        name = norm(app.name)
        if q in app.keys():
            score = 0
        elif name.startswith(q):
            score = 1
        elif any(word.startswith(q) for word in re.split(r"[\s\-_.]+", name)):
            score = 2
        elif (app.generic and q in norm(app.generic)) or any(q in k for k in app.keys()):
            score = 3
        else:
            continue
        ranked.append((score, name, app))
    ranked.sort(key=lambda r: (r[0], r[1]))
    return [(score == 0, app) for score, _, app in ranked[:MAX_MATCHES]]


# ---------------------------------------------------------------- Linux: desktop entries

def desktop_dirs(env: dict, home: str) -> list[str]:
    """The `applications` folders, most important first (the XDG base directory spec), and Flatpak's and Snap's
    when the session's XDG_DATA_DIRS leaves them out. POSIX paths, wherever this runs."""
    data_home = env.get("XDG_DATA_HOME") or posixpath.join(home, ".local", "share")
    bases = [data_home, *[d for d in (env.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":") if d]]
    for extra in (posixpath.join(home, ".local", "share", "flatpak", "exports", "share"),
                  "/var/lib/flatpak/exports/share"):
        if extra not in bases:
            bases.append(extra)
    out = [posixpath.join(b, "applications") for b in bases]
    if "/var/lib/snapd/desktop/applications" not in out:
        out.append("/var/lib/snapd/desktop/applications")
    return out


def parse_desktop(text: str) -> dict[str, str]:
    """The [Desktop Entry] group's keys, without the localized ones (Name[fr])."""
    group, out = None, {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("["):
            group = line
            continue
        if group != "[Desktop Entry]" or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if "[" not in key:
            out.setdefault(key, value.strip())
    return out


def unescape(value: str) -> str:
    """A string value's escapes: \\s, \\n, \\t, \\r and \\\\."""
    return re.sub(r"\\([sntr\\])", lambda m: {"s": " ", "n": "\n", "t": "\t", "r": "\r", "\\": "\\"}[m.group(1)],
                  value)


def exec_argv(line: str) -> list[str] | None:
    """An Exec line's arguments, without the field codes: what the helper runs, never through a shell."""
    try:
        parts = shlex.split(unescape(line), posix=True)
    except ValueError:
        return None
    out = []
    for part in parts:
        if FIELD_CODE.fullmatch(part):
            continue
        part = FIELD_CODE.sub("", part.replace("%%", "\0")).replace("\0", "%")
        if part:
            out.append(part)
    return out or None


def program(argv: list[str]) -> str | None:
    """The app's own program in an Exec line: past `env VAR=value`, and None for a launcher such as flatpak."""
    args = list(argv)
    if args and os.path.basename(args[0]) == "env":
        args = [a for a in args[1:] if "=" not in a and not a.startswith("-")]
    if not args or os.path.basename(args[0]) in LAUNCHERS:
        return None
    return os.path.basename(args[0])


def _executable(name: str, which) -> bool:
    if os.path.isabs(name):
        return os.access(name, os.X_OK)
    return which(name) is not None


def desktop_apps(dirs: list[str], which=shutil.which) -> list[App]:
    """The apps a launcher would list. The first entry of an id wins, so an entry in the person's own folder hides
    the system's, as the spec says; hidden entries, NoDisplay ones and those whose TryExec is missing are left out."""
    seen: set[str] = set()
    apps: list[App] = []
    for base in dirs:
        if not os.path.isdir(base):
            continue
        for root, folders, files in os.walk(base):
            folders.sort()
            for file in sorted(files):
                if not file.endswith(".desktop"):
                    continue
                path = os.path.join(root, file)
                app_id = os.path.relpath(path, base).replace(os.sep, "-")
                if app_id in seen:
                    continue
                seen.add(app_id)
                try:
                    if os.path.getsize(path) > MAX_ENTRY_BYTES:
                        continue
                    with open(path, encoding="utf-8", errors="replace") as fh:
                        entry = parse_desktop(fh.read())
                except OSError:
                    continue
                app = _desktop_app(app_id, entry, which)
                if app is not None:
                    apps.append(app)
    return apps


def _desktop_app(app_id: str, entry: dict[str, str], which) -> App | None:
    if entry.get("Type") != "Application":
        return None
    if entry.get("NoDisplay", "").lower() == "true" or entry.get("Hidden", "").lower() == "true":
        return None
    name, argv = unescape(entry.get("Name", "")).strip(), exec_argv(entry.get("Exec", ""))
    if not name or not argv:
        return None
    try_exec = entry.get("TryExec")
    if try_exec and not _executable(unescape(try_exec), which):
        return None
    stem = app_id[:-len(".desktop")]
    aliases = [stem]
    if "." in stem:
        aliases.append(stem.rsplit(".", 1)[-1])  # org.gnome.Calculator: Calculator
    own = program(argv)
    if own:
        aliases.append(own)
    if entry.get("StartupWMClass"):
        aliases.append(entry["StartupWMClass"])
    return App(app_id, name[:300], _unique(aliases), generic=unescape(entry.get("GenericName", ""))[:300] or None,
               command=argv)


def window_keys(app: App) -> set[str]:
    """What an app's windows may go by on X11: their window class or instance name (WM_CLASS), which toolkits
    set from the app's id, its program or the entry's StartupWMClass."""
    return {a.lower() for a in (*app.aliases, app.id[:-len(".desktop")] if app.id.endswith(".desktop") else app.id)}


# ---------------------------------------------------------------- macOS: bundles

def mac_apps(home: str, dirs=MAC_DIRS, extra=MAC_EXTRA) -> list[App]:
    """The .app bundles in the folders where apps are installed, and one level of folders inside them."""
    paths: list[str] = []
    for d in dirs:
        d = d.replace("~", home, 1) if d.startswith("~") else d
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for n in names:
            p = os.path.join(d, n)
            if n.endswith(".app"):
                paths.append(p)
            elif os.path.isdir(p) and not n.startswith("."):  # Utilities, an Office folder (repeats go below)
                try:
                    paths.extend(os.path.join(p, m) for m in sorted(os.listdir(p)) if m.endswith(".app"))
                except OSError:
                    pass
    paths.extend(p for p in extra if os.path.isdir(p))
    seen: set[str] = set()
    apps = []
    for p in paths:
        app = mac_bundle_app(p)
        if app is not None and app.id not in seen:
            seen.add(app.id)
            apps.append(app)
    return apps


def mac_bundle_app(path: str) -> App | None:
    try:
        with open(os.path.join(path, "Contents", "Info.plist"), "rb") as fh:
            info = plistlib.load(fh)
    except (OSError, plistlib.InvalidFileException, ValueError):
        return None
    bundle = info.get("CFBundleIdentifier")
    if not isinstance(bundle, str) or not bundle:
        return None
    stem = os.path.basename(path)[:-len(".app")]
    name = next((v for v in (info.get("CFBundleDisplayName"), info.get("CFBundleName")) if isinstance(v, str) and v),
                stem)
    aliases = [v for v in (stem, info.get("CFBundleName"), info.get("CFBundleExecutable")) if isinstance(v, str)]
    return App(bundle[:300], name[:300], _unique(aliases), path=path)


# ---------------------------------------------------------------- Windows: the Start menu

def start_apps(rows: list) -> list[App]:
    """Get-StartApps' rows ({name, id}) as apps; an AppID names a packaged app (Family!App) or a program."""
    apps, seen = [], set()
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        name, app_id = row.get("name"), row.get("id")
        if not isinstance(name, str) or not isinstance(app_id, str) or not name or not app_id or app_id in seen:
            continue
        seen.add(app_id)
        aliases = []
        if "!" in app_id:  # Microsoft.WindowsCalculator_8wekyb3d8bbwe!App
            family = app_id.split("!", 1)[0].split("_", 1)[0]
            aliases += [family, family.rsplit(".", 1)[-1]]
        else:
            base = re.split(r"[\\/]", app_id)[-1]
            if base.lower().endswith(".exe"):
                aliases += [base[:-4], base]
        apps.append(App(app_id[:500], name[:300], _unique(aliases)))
    return apps


def _unique(values: list[str]) -> list[str]:
    out, seen = [], set()
    for v in values:
        if v and v.lower() not in seen:
            seen.add(v.lower())
            out.append(v[:300])
    return out


def child_env(env: dict) -> dict:
    """The environment an app the helper starts gets: the session's, without AEL's own variables."""
    return {k: v for k, v in env.items()
            if not k.startswith(("AEL_", "ELECTRON_", "PYTHON")) and k not in ("NODE_OPTIONS", "VIRTUAL_ENV")}
