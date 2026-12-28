"""Finding installed apps by name and opening them (ael.hands.apps, the helper's apps op and open action;
decision 0024), with desktop entries and bundles written for the test and a fake backend."""
from __future__ import annotations

import plistlib

import pytest

from ael.hands import __main__ as loop
from ael.hands import apps as installed
from ael.hands.common import Refused, Target

AEL = 100


def entry(folder, name, body):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / name).write_text("[Desktop Entry]\n" + body, encoding="utf-8")


def test_exec_lines_lose_their_field_codes_and_never_go_through_a_shell():
    assert installed.exec_argv("gnome-calculator") == ["gnome-calculator"]
    assert installed.exec_argv("gedit %U") == ["gedit"]
    assert installed.exec_argv('"/opt/My App/app" --new-window %u') == ["/opt/My App/app", "--new-window"]
    assert installed.exec_argv("app --name=%c --icon %i %F") == ["app", "--name=", "--icon"]
    assert installed.exec_argv("printf 100%%") == ["printf", "100%"]
    assert installed.exec_argv('sh -c "echo; rm -rf ~"') == ["sh", "-c", "echo; rm -rf ~"]  # one argument: no shell parses it
    assert installed.exec_argv('app "unterminated') is None
    assert installed.exec_argv("%U") is None
    assert installed.unescape(r"a\sb\\c") == "a b\\c"


def test_desktop_entries_are_read_as_a_launcher_lists_them(tmp_path):
    home, system = tmp_path / "home" / "applications", tmp_path / "usr" / "applications"
    entry(system, "org.gnome.Calculator.desktop",
          "Type=Application\nName=Calculator\nName[fr]=Calculatrice\nGenericName=Calculator\nExec=gnome-calculator\n"
          "StartupWMClass=gnome-calculator\n")
    entry(system, "org.gnome.gedit.desktop", "Type=Application\nName=Text Editor\nExec=gedit %U\n")
    entry(system, "hidden.desktop", "Type=Application\nName=Hidden\nExec=hidden\nNoDisplay=true\n")
    entry(system, "link.desktop", "Type=Link\nName=A link\nURL=https://example.com\n")
    entry(system, "missing.desktop", "Type=Application\nName=Missing\nExec=missing\nTryExec=missing-binary\n")
    entry(system, "masked.desktop", "Type=Application\nName=Masked\nExec=masked\n")
    entry(home, "masked.desktop", "Type=Application\nName=Masked\nExec=masked\nHidden=true\n")  # the person hid it
    entry(system / "kde4", "konsole.desktop", "Type=Application\nName=Konsole\nExec=env QT=1 konsole\n")
    entry(system, "flat.desktop", "Type=Application\nName=Flat\nExec=/usr/bin/flatpak run org.flat.App\n")
    # a runtime shared by many apps (and by AEL itself) is never an app's name, so it never matches AEL's windows
    entry(system, "notes.desktop", "Type=Application\nName=Notes\nExec=env A=1 /opt/notes/electron main.js %U\n")
    (system / "broken.desktop").write_bytes(b"\xff\xfe[Desktop Entry]\nType=Application\n")
    apps = installed.desktop_apps([str(home), str(system)], which=lambda name: None)
    by_id = {a.id: a for a in apps}
    assert sorted(by_id) == ["flat.desktop", "kde4-konsole.desktop", "notes.desktop", "org.gnome.Calculator.desktop",
                             "org.gnome.gedit.desktop"]
    calc = by_id["org.gnome.Calculator.desktop"]
    assert calc.name == "Calculator" and calc.command == ["gnome-calculator"] and calc.generic == "Calculator"
    assert calc.aliases == ["org.gnome.Calculator", "Calculator", "gnome-calculator"]
    assert by_id["kde4-konsole.desktop"].aliases[-1] == "konsole"  # past env and its variables
    assert "flatpak" not in by_id["flat.desktop"].aliases
    assert installed.window_keys(by_id["notes.desktop"]) == {"notes"}
    assert installed.window_keys(calc) >= {"gnome-calculator", "org.gnome.calculator"}


def test_the_xdg_folders_come_in_order_with_flatpak_and_snap(tmp_path):
    dirs = installed.desktop_dirs({"XDG_DATA_DIRS": "/a:/b"}, "/home/u")
    assert dirs[:3] == ["/home/u/.local/share/applications", "/a/applications", "/b/applications"]
    assert "/var/lib/flatpak/exports/share/applications" in dirs and dirs[-1] == "/var/lib/snapd/desktop/applications"
    assert installed.desktop_dirs({"XDG_DATA_HOME": "/x"}, "/h")[1:3] == ["/usr/local/share/applications",
                                                                          "/usr/share/applications"]


def bundle(folder, name, info):
    contents = folder / f"{name}.app" / "Contents"
    contents.mkdir(parents=True)
    with open(contents / "Info.plist", "wb") as fh:
        plistlib.dump(info, fh, fmt=plistlib.FMT_BINARY)


def test_mac_bundles_are_found_with_their_ids(tmp_path):
    apps_dir = tmp_path / "Applications"
    bundle(apps_dir, "Calculator", {"CFBundleIdentifier": "com.apple.calculator", "CFBundleName": "Calculator",
                                    "CFBundleExecutable": "Calculator"})
    bundle(apps_dir / "Utilities", "Terminal", {"CFBundleIdentifier": "com.apple.Terminal",
                                                "CFBundleDisplayName": "Terminal"})
    bundle(apps_dir, "NoId", {"CFBundleName": "NoId"})
    bundle(tmp_path / "home" / "Applications", "Calculator", {"CFBundleIdentifier": "com.apple.calculator"})
    found = installed.mac_apps(str(tmp_path / "home"), dirs=(str(apps_dir), "~/Applications"), extra=())
    assert [(a.id, a.name) for a in found] == [("com.apple.calculator", "Calculator"),
                                               ("com.apple.Terminal", "Terminal")]
    assert found[0].path.endswith("Calculator.app")


def test_start_apps_name_packaged_apps_and_programs():
    found = installed.start_apps([
        {"name": "Calculator", "id": "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"},
        {"name": "Notepad++", "id": "{6D809377-6AF0-444B-8957-A3773F02200E}\\Notepad++\\notepad++.exe"},
        {"name": "Calculator", "id": "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"},
        {"name": "", "id": "x"}, "junk",
    ])
    assert [(a.name, a.aliases) for a in found] == [
        ("Calculator", ["Microsoft.WindowsCalculator", "WindowsCalculator"]),
        ("Notepad++", ["notepad++", "notepad++.exe"])]


def test_a_name_picks_exact_names_first():
    apps = [installed.App("org.gnome.Calculator.desktop", "Calculator", ["gnome-calculator"]),
            installed.App("org.gnome.gedit.desktop", "Text Editor", ["gedit"], generic="Text Editor"),
            installed.App("org.kde.kwrite.desktop", "KWrite", ["kwrite"], generic="Text Editor"),
            installed.App("libreoffice-calc.desktop", "LibreOffice Calc", ["libreoffice"])]
    assert [(e, a.name) for e, a in installed.match(apps, "calculator")] == [(True, "Calculator")]
    assert [(e, a.name) for e, a in installed.match(apps, "  GEDIT ")] == [(True, "Text Editor")]
    assert [a.name for _, a in installed.match(apps, "calc")] == ["Calculator", "LibreOffice Calc"]
    assert [(e, a.name) for e, a in installed.match(apps, "text editor")] == [(True, "Text Editor"), (False, "KWrite")]
    assert installed.match(apps, "photoshop") == [] and installed.match(apps, " ") == []


def test_apps_get_the_sessions_environment_without_aels():
    env = installed.child_env({"PATH": "/bin", "DISPLAY": ":0", "AEL_TOKEN": "x", "ELECTRON_RUN_AS_NODE": "1",
                               "PYTHONPATH": "/x", "NODE_OPTIONS": "--inspect", "HOME": "/h"})
    assert env == {"PATH": "/bin", "DISPLAY": ":0", "HOME": "/h"}


class FakeHands:
    name = "fake"

    def __init__(self):
        self.apps_list = [installed.App("calc.desktop", "Calculator", ["gnome-calculator"]),
                          installed.App("ael.desktop", "AEL", ["ael"]),
                          installed.App("keepassxc.desktop", "KeePassXC", ["keepassxc"])]
        self.opened = []

    def hello(self):
        return {"backend": self.name, "accessibility": True, "accessibility_note": None}

    def size(self):
        return {"width": 800, "height": 600}

    def target(self, x, y):
        return Target(pid=300, app="gnome-calculator", name="gnome-calculator", title="Calculator")

    def apps(self, query, protected):
        return [{**a.as_dict(), "exact": e, "protected": a.id == "ael.desktop" and AEL in protected}
                for e, a in installed.match(self.apps_list, query)]

    def find_app(self, app_id):
        return next((a for a in self.apps_list if a.id == app_id), None)

    def open_app(self, app, protected):
        if app.id == "ael.desktop" and AEL in protected:
            raise Refused("protected", "AEL is AEL itself")
        self.opened.append(app.id)
        return {"how": "launched", "pid": 300}


SCOPE = {"apps": ["calculator"], "deny_apps": ["keepass"], "deny_titles": ["bank"]}


@pytest.fixture
def helper():
    h = loop.Helper(FakeHands())
    h.handle({"op": "hello", "protect": [AEL]})
    return h


def test_the_apps_op_lists_what_a_name_picks(helper):
    assert helper.handle({"op": "apps", "query": "calc"})["apps"][0]["id"] == "calc.desktop"
    assert helper.handle({"op": "apps", "query": "AEL"})["apps"][0]["protected"] is True
    for bad in ("", " ", 7, "x" * 201):
        with pytest.raises(Refused) as exc:
            helper.handle({"op": "apps", "query": bad})
        assert exc.value.code == "bad_request"


def test_opening_starts_only_an_app_it_found_within_the_scope(helper):
    out = helper.handle({"op": "act", "action": "open", "app": "calc.desktop", "scope": SCOPE})
    assert out["how"] == "launched" and out["app"]["name"] == "Calculator" and out["target"]["title"] == "Calculator"
    assert helper.hands.opened == ["calc.desktop"]
    cases = [({"app": "gnome-calculator --evil"}, "changed"),  # not an id it found: it starts nothing
             ({"app": "keepassxc.desktop", "scope": {**SCOPE, "apps": ["*"]}}, "denied"),
             ({"app": "ael.desktop", "scope": {**SCOPE, "apps": ["*"]}}, "protected"),
             ({"app": "ael.desktop"}, "outside"),
             ({"app": ""}, "bad_request"), ({"app": "calc.desktop", "scope": "all"}, "bad_request")]
    for extra, code in cases:
        with pytest.raises(Refused) as exc:
            helper.handle({"op": "act", "action": "open", "scope": SCOPE, **extra})
        assert exc.value.code == code, extra
    assert helper.hands.opened == ["calc.desktop"]


def test_a_backend_that_cannot_open_apps_says_so():
    h = loop.Helper(type("Bare", (), {"hello": FakeHands.hello, "size": FakeHands.size, "name": "bare"})())
    for req in ({"op": "apps", "query": "x"}, {"op": "act", "action": "open", "app": "x"}):
        with pytest.raises(Refused) as exc:
            h.handle(req)
        assert exc.value.code == "unsupported"
